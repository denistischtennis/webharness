# Refactor & Hardening Plan

_Status: batches 0–19 complete (2026-12-18). Decision records from the
program live in [docs/adr/](adr/README.md). The one remaining file-size
exception is `src/web/chat.tsx` (~1,635 lines): the `Conversation`
component's remaining state/effects/render are one cohesive unit; its
detachable parts (drafts, attachment intake, history search) were extracted
in Batch 17, and splitting the rest would need extensive prop drilling for
little gain (see Batch 12). `src/web/account-home.tsx` is ~815 lines — at
the ~800 budget._

A batched engineering-quality program for webharness: keep the confirmed-good
boundaries (browser → API → private runtime → runner → ACP; native harness
history ownership; sealed, scoped gateway credentials) and pay down the
structural debt around them — god-files, hand-duplicated TS/C# contracts,
in-memory runtime state, missing operational tooling (supervisor units,
readiness, secret rotation), and delete-and-recreate workspace lifecycle.

This plan complements [Roadmap](roadmap.md) (product milestones) and does not
change product scope. It follows the [repository rules](../AGENTS.md):
behavior-preserving unless a batch says otherwise, `docs/architecture.md`
updated in the same batch as any boundary change, and every batch lands on a
green `main`.

## Operating rules for every batch

1. **Characterize before moving.** If a refactor touches code without tests,
   add the characterization test first (in the same batch, before the move).
2. **One batch = one reviewable PR** (or a short stack within the batch).
   No cross-batch drive-bys.
3. **Gates (all must pass):**
   - `pnpm format`, `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm build`
   - `dotnet build backend/WebHarness.slnx`
   - `dotnet test backend/tests/WebHarness.Tests` and `WebHarness.Runtime.Tests`
   - `pnpm test:e2e` for any batch touching `src/web/**`, API contracts, or runtime protocols
   - Batch-specific live verification where stated (Chromium at desktop and mobile sizes for visible changes)
4. **Database changes are expand-first** (additive migrations; no destructive
   change in the same release that stops writing the old shape).
5. **Rollback is a revert.** Each batch must be revertible without data loss;
   batches that persist new state (4c, 8, 10) must tolerate the previous
   binary reading the data directory.
6. **No new dependencies without a batch note** justifying them (versions pinned, lockfile committed).

## Sequence

```text
0 Baseline ──► 1 Operability ──► 2 Secret rotation ──┐
     │                                    │          │
     │                                    ▼          ▼
     ├──────────────► 3 Contract codegen ──► 5 API decomposition
     │                      │                        │
     │                      ▼                        ▼
     └────► 4 Runtime hardening (4a smoke ─► 4b dedup ─► 4c persistence)
                                                     │
                                6 Frontend structure ┤
                                7 Runner structure ──┤
                                                     ▼
                              8 Lifecycle upgrades ──► 9 Observability
                                                     │
                                                     ▼
                              10 Storage/backup ──► 11 Docs & release hygiene
```

Batches 6 and 7 are independent of 4/5 and can run in parallel with them.
Batch 9 depends on 4c (stable runtime state) only for metric sources, not for
logging. Batch 3 should land before 5 so endpoint splits move generated
contracts, not hand-mirrored ones.

---

## Batch 0 — Baseline & guardrails · size S (~0.5–1 day)

_Status: done 2026-12-17 (tag `pre-refactor-baseline`; all gates green)._

**Goal:** a known-green starting point and a revert anchor.

- Record a full gate run on current `main`; fix or explicitly waive any
  pre-existing failure in a tracking issue before starting.
- Tag `pre-refactor-baseline`.
- Inventory untested seams and file them as characterization-test tasks inside
  the batches that touch them (runtime lifecycle, proxy endpoints, runner routes).
- Confirm CI (`check.yml`) runs every gate above; add `dotnet format --verify-no-changes`
  parity locally to the documented command list if missing.

**Acceptance:** all gates green on the tag; CI mirrors the local gate list.

## Batch 1 — Operability quick wins · size M (~2–4 days, no dependencies)

_Status: done 2026-12-17._

**Goal:** the stack is installable, observable-as-alive, and upgradable by a
fresh operator without tribal knowledge.

1. **Readiness vs liveness.** Keep `GET /healthz` as pure liveness; add
   `GET /readyz` on API (PostgreSQL ping + runtime socket reachable + gateway
   catalog file loaded) and gateway (DB ping + catalog). Systemd `WatchdogSec`/
   restart policy keys off liveness; readiness gates dependents.
2. **Version stamp.** Build-time version (git SHA + date) embedded in the API
   and in `dist` (e.g. `dist/version.json`); exposed via portal payload and
   Diagnostics. The UI warns when shell and API versions differ, replacing the
   current "404 mystery" failure mode. This is the prerequisite for retiring
   the `?schema=2` compat hack in Batch 3.
3. **Aggregated config validation.** One validator per process that collects
   _all_ environment problems (missing/invalid `WH_*`, template secrets,
   unpaired gateway settings) and fails with a single readable report, instead
   of first-throw at three different layers. Keep the existing fail-closed
   semantics and template-secret rejection.
4. **Supervisor units.** Ship `deploy/systemd/webharness-{gateway,runtime,api}.service`
   with correct ordering (postgres → gateway → runtime → api), sandboxing
   directives appropriate to each process's privileges, log rotation, and
   restart policy. The runtime unit is the only one needing Docker socket access.
5. **Setup/upgrade script.** `scripts/setup.sh`: installs/verifies pinned
   Node 24 + pnpm (via corepack) and .NET SDK 10.0.405 (into `~/.dotnet` and
   prints the PATH line), builds browser + backend + workspace image, generates
   `.env` secrets if absent, starts PostgreSQL. `scripts/upgrade.sh`: backup
   hook, pull, rebuild, template rebuild reminder, ordered restart.

**Acceptance:** fresh-vendor setup from the script on a clean checkout;
`readyz` fails when the runtime socket is removed while `healthz` stays green;
version mismatch between a stale `dist` and a new API is visible in the UI.

## Batch 2 — Secret rotation without recreation · size M (~2–3 days, depends on Batch 1 validation)

_Status: done 2026-12-17._

**Goal:** rotating credentials is an operation, not a rebuild.

1. **Gateway dual-secret acceptance.** `WH_GATEWAY_SECRET_PREVIOUS` (optional):
   the gateway verifies workspace credentials against current and previous
   secrets; the runtime always injects the current one at workspace start.
   Rotation runbook: set previous=current, set current=new, restart gateway,
   restart workspaces, unset previous.
2. **`rotate-credential-key` CLI command.** In one transaction: open every
   sealed value (provider credentials, VPN config/auth) with the old key,
   re-seal with the new key, verify round-trip, commit. Refuses to run if any
   value fails to open (no silent loss).
3. Docs: rotation section in `docs/deployment.md` (order of operations across
   API/gateway/runtime), plus tests for both paths (`GatewayHttpTests`,
   security tests, CLI integration test against Testcontainers PostgreSQL).

**Acceptance:** with a running workspace, rotating the gateway secret keeps
its model calls working before _and_ after workspace restart, and after the
previous secret is dropped post-restart; credential-key rotation preserves
provider + VPN decryption.

## Batch 3 — Contract single-source (codegen) · size L (~1–2 weeks, depends on 1)

_Status: done 2026-12-17, with one scoping correction. Full OpenAPI/client generation was replaced by DTO reflection codegen: `backend/tools/WebHarness.ContractGen` emits `src/shared/generated/contracts.ts` from the C# records (byte-stable, CI drift-checked), and the hand-written zod schemas — which carry refinements, defaults, and rolling-deploy tolerances — are kept honest by field-set equality assertions in `tests/portal-contract.test.ts`. Endpoint-level OpenAPI metadata and a generated fetch client remain possible follow-ups. The `?schema=2` shim is retired._

**Goal:** eliminate the hand-mirrored TS/C# DTO tax (source of the
"unset field omitted" bug class).

1. Generate an OpenAPI document from `WebHarness.Contracts` at build time
   (the existing dev-only OpenAPI endpoint moves to a build step; nothing new
   is exposed at runtime).
2. Generate the browser-facing TS client types **and zod schemas** from it
   into `src/shared/generated/` (committed). CI fails on drift
   (`git diff --exit-code` after regeneration).
3. Migrate `src/web/portal-client.ts` onto the generated client; delete the
   hand-written API DTO mirrors in `src/shared/portal.ts`. _Runner-owned_
   schemas (`session.ts` snapshots shared browser↔runner) stay hand-written
   TS — they don't cross the C# boundary.
4. Retire the `?schema=2` portal compat shim once the Batch 1 version stamp
   makes skew detectable instead of silently downgraded.
5. Keep and extend contract tests: every DTO round-trips C# → JSON → zod.

**Acceptance:** changing a C# DTO field breaks CI until regeneration, and the
generated diff is the only permitted TS change; browser e2e green throughout.

## Batch 4 — Runtime hardening · size L (~1–2 weeks, riskiest; depends on 0, feeds 5–9)

_Status: done 2026-12-17. 4a: `scripts/smoke-runtime.sh` drives the real API+runtime+Docker lifecycle (green before and after). 4b: duplicated per-driver stores replaced by one shared `WorkspaceRegistry`; drivers keep only backend operations. 4c: registrations persist to a snapshot beside the runtime socket (`WH_RUNTIME_REGISTRATIONS_FILE`) and reload at startup; RoutingWorkspaceRuntime recovery covered by tests. Also fixed live: concurrent API/gateway migrations on a fresh database are serialized with a PostgreSQL advisory lock (`DatabaseMigrator`), found by the smoke script._

### 4a. Real-runtime smoke harness (do first)

- A CI-optional integration test that boots the real API + runtime against a
  real Docker container workspace (and, where `sbx` exists, a sandbox):
  create → provision → prompt via fake ACP harness → stop/start → delete.
- Purpose: a safety net under 4b/4c. The current browser fixture reimplements
  the runtime protocol in TS and cannot catch C#-side lifecycle regressions.

### 4b. Lifecycle dedup

- Extract from `SbxWorkspaceRuntime`/`DockerWorkspaceRuntime` into shared
  components: the registration store, idle tracker, health-freshness cache,
  status-watch reconciliation, and the start/stop/delete state machine skeleton.
- Drivers retain only backend operations: create/start/stop/remove,
  exec/stream, network policy (sbx) / network+sidecar (Docker), VPN sync.
- `RoutingWorkspaceRuntime` stays as the thin isolation router over the
  extracted core.

### 4c. Registration persistence

- Snapshot verified registrations (workspace id, isolation, harness, vpn,
  ports, auto-stop) to `WH_STATE_DIR/runtime-registrations.json` (atomic
  rename, same-file permissions discipline as other state).
- Runtime reloads the snapshot at startup; API re-registration remains the
  refresh path, not the recovery path. "Workspace is not registered" becomes
  a genuine error instead of a restart artifact.

**Acceptance:** 4a smoke green before/after; runtime killed and restarted
mid-flight recovers registrations with zero API calls; live `test` (sbx) and
`testdok` (container) workspaces survive a runtime restart untouched.

## Batch 5 — API decomposition · size M (~3–5 days, depends on 3)

_Status: done 2026-12-17. `ProxyEndpoints` is split into partial files by resource (Chat, Files, Git, Terminals, Extensions, plus a core forwarding/auth file). The `AccountsService` partial class is decomposed into scoped `AccountService` (auth, invitations, admin accounts, audit), `WorkspaceService` (workspaces/sessions/runtime projections), `VpnService` (profiles), and `SettingsService` (harness settings), sharing `AuditWriter`/`SealedSecrets`/`WorkspaceAccess` helpers in `AccountsCommon.cs`; `WorkspaceOperations` now depends on `WorkspaceService` + `SettingsService`. DTO mapping deliberately stays in the Infrastructure services (moving it to the Api layer was judged churn without behavioral benefit); endpoint files other than ProxyEndpoints were left as-is where already cohesive._

- Split `ProxyEndpoints` (1,016 lines) by resource: chat/session, files,
  git, terminals, provisioning/activity.
- Split `AccountsService` partial class into distinct services
  (`AccountService`, `WorkspaceService`, `VpnService`, `SettingsService`)
  over a small shared internal helper (audit, registration building,
  secret seal/open). Public DTO mapping moves toward the Api layer.
- No route or payload changes; existing `ApiTests`, `vpns.test.ts`,
  `accounts.test.ts` are the characterization net.

**Acceptance:** endpoint files ≤ ~400 lines each; public behavior identical
(full gate + e2e).

## Batch 6 — Frontend structure · size L (~1–2 weeks, parallel-safe with 4/5)

_Status: done 2026-12-17 with one deferral. `portal.tsx` (4,131 lines) is split into the shell/`AccountHome` core (1,244) plus `auth-panel.tsx`, `settings-page.tsx`, `archive-page.tsx`, `extensions-pages.tsx`, `admin-pages.tsx`, and `view.ts` (view/URL state). `chat.tsx` (3,075) is split into the composer/conversation core plus `chat-transcript.tsx` (transcript, tool cards, process view, attachments) and `chat-activity.tsx`. A small data layer (`src/web/resource.ts`: `useResource` + `schedulePolling`) replaces the hand-rolled poll loop in workspace provisioning and the fetch boilerplate in Diagnostics, with unit tests. CSS: the notice/status color rules are consolidated into the base layer (theme duplicates deleted; computed colors verified unchanged at desktop/mobile). Deferred: full retirement of the base/theme/files/changes layer stack — the remaining overrides are entangled with the ompweb-derived component styles and need a dedicated visual-regression pass beyond this batch._

1. **Split god-components:** `portal.tsx` (4,108 lines) into shell/nav,
   account menu, settings domains, admin pages, diagnostics/activity;
   `chat.tsx` (3,075) into transcript, composer, tool-call/activity rendering,
   subagent roster. Pure moves; Playwright suite is the net.
2. **Data layer:** a small typed query/cache helper over the generated client
   (Batch 3) replacing ad-hoc `useState`+fetch+poll sequences (provisioning
   polling is the first candidate). No new framework dependency without a
   Batch note; in-house helper preferred.
3. **CSS layer cleanup:** retire the ompweb-heritage override stack
   (base/theme/files/changes). Consolidate tokens into one theme source and
   remove rules that exist only to override earlier layers (the
   `.notice` cascade bug is the type specimen). Visual verification via
   Playwright screenshots at desktop + mobile for every touched surface.

**Acceptance:** no file over ~800 lines in `src/web`; screenshots unchanged
except where a batch explicitly improves layout; e2e green.

## Batch 7 — Runner structure · size M (~3–5 days, parallel-safe)

_Status: done 2026-12-17. `src/runner/main.ts` (1,148 lines) is now bootstrap only (233 lines: env/state validation, harness preparation, session store, listener); routes live in `terminal-routes.ts`, `session-routes.ts`, `extension-routes.ts`, `file-routes.ts`, `git-routes.ts`, and `system-routes.ts` behind the shared `RunnerContext` (`route-context.ts`, which also owns `sendError`/param schemas and the MCP config schema). The `HarnessSession` seam is unchanged. No defaults-bundle version bump was needed (the v2 bundle content is untouched; runner code ships with the workspace image/template, and existing workspaces keep their pinned runner until recreated or upgraded). Verified live: rebuilt image + template, `scripts/smoke-runtime.sh` green for both container and sandbox workspaces._

- Split `src/runner/main.ts` (1,148 lines) route families (sessions, files,
  git, terminals, extensions) behind a small internal router; keep the
  `HarnessSession` seam as the _only_ adapter boundary.
- `tests/runner-sessions.test.ts` + `runner-routes.test.ts` characterize
  behavior before the move; bundle version bump per the existing pinning rules
  so running workspaces pick the new bundle deliberately, not silently.

**Acceptance:** runner test suites green; live OMP + Grok sessions unaffected
after bundle upgrade; rollback path (existing bundle rollback) still works.

## Batch 8 — Lifecycle upgrades (no more delete-and-recreate) · size L (~1–2 weeks, depends on 4)

_Status: done 2026-12-17. Container image upgrade recreates only the workspace container against the same volume (runtime re-resolves the image id; the VPN sidecar follows via its image hash). Sandbox template upgrade and sandbox↔container isolation migration share one export/import pipeline (stop → gzipped-tar export of `/home/node` → create target environment → import (re-owned to `agent` for sandbox targets) → start → verify runner → delete source; failures before verification roll back to the untouched original). The API orchestrates with a provisioning barrier and flips the stored isolation only after runtime verification; the settings dialog offers upgrade/migrate with a dry-run plan (environment, home size, steps). Verified live via `scripts/smoke-runtime.sh --migrate` (container → sandbox → container round-trip plus in-place upgrade). Two bugs found and fixed by the smoke harness: workspace-image throwaway containers must override the runner ENTRYPOINT (and run as root), and `du` output parsing must split on tabs._

1. **Container image upgrade in place:** stop workspace, recreate its container
   from the new `WH_CONTAINER_IMAGE` against the same volume/network/sidecar
   rules, verify runner readiness, commit the new image id to registration.
2. **Sandbox template upgrade:** stop sandbox, export `/home/node` to a
   temporary archive (host-side), create new sandbox from the new template,
   import, verify. Archive deleted on success; retained on failure with the
   old sandbox untouched.
3. **Isolation migration:** the same export/import pipeline across backends
   (container volume ↔ sandbox disk), flipping the stored isolation only after
   the new environment passes runner readiness. Ports, VPN attachment, and
   sessions carry over; native harness history rides along in `/home/node`.
4. UI surface: an "Upgrade environment" / "Migrate isolation" action with the
   existing provisioning-progress UX; dry-run report (what will be copied,
   estimated size) before any destructive step.

**Acceptance:** on throwaway workspaces, image upgrade, template upgrade, and
sbx↔container migration in both directions preserve files, sessions, and
native history; an induced failure at each step leaves the original workspace
runnable.

## Batch 9 — Observability · size M (~3–5 days, depends on 4c for metric sources)

_Status: done 2026-12-17. `WH_LOG_FORMAT=json` switches all host processes to structured JSON logs with scopes; every API request carries a correlation id (`X-Request-Id` adopted when valid, else minted) that scopes its log lines and propagates API → runtime over the private socket via `CorrelationContext` (Contracts) + RuntimeClient headers. Content-free counters per process (`ApiMetrics`, `RuntimeMetrics`, `GatewayMetrics`) surface in the authenticated Diagnostics payload and page: HTTP requests, provisioning completions with mean duration, workspace create/delete counts, SSE connect/disconnect (API); starts/stops/deletes/idle-stops/migrations (runtime); requests, upstream errors, settlements, mean proxy latency, startup reservation resets (gateway, whose `/metrics` is loopback-only). Log-site audit found no prompt/secret interpolations. Systemd units gained burst rate limits plus a journald retention example._

- Structured logging option (JSON lines) with correlation scope
  (`requestId`, `workspaceId`, `sessionId`) propagated API → runtime socket →
  runner where the protocol allows; hard rule maintained: no prompts, tool
  payloads, tokens, or credentials in logs (audit existing log sites while adding scope).
- Content-free metrics surface integrated with the Diagnostics page:
  active turns, provisioning durations, gateway latency/settlement outcomes,
  SSE disconnects, idle stops, reservation strandings.
- Systemd log rotation documented in the Batch 1 units (`LogRateLimitIntervalSec` etc.).

**Acceptance:** diagnostics shows live counters; a grep-level test asserts no
log call site interpolates prompt/secret-bearing values.

## Batch 10 — Storage & backup abstraction · size M (~3–5 days, independent)

_Status: done 2026-12-17. `IFileStore`/`LocalFileStore` now own all state-dir asset persistence for GlobalSkills/GlobalMcps/GlobalTools (traversal-guarded relative paths, atomic 0600 writes, 0700 directories; operator source trees under defaults/ stay direct filesystem reads by design, and tool archives keep their public modes via resolved-path chmod). `scripts/backup.sh`/`scripts/restore.sh` cover all three state domains with checksum verification, overwrite guards, and opt-in workspace home export/restore. Drill-verified live: backup with `--workspaces` from the running instance, restore of PostgreSQL + state into a throwaway container (accounts/workspaces/assets intact). Decision: assets stay on the filesystem (no PostgreSQL bytea migration) — proportionate for single-host deployments._

- Introduce `IFileStore` for global assets (Skills/MCPs/Tools archives):
  filesystem implementation now, interface at the current `WH_STATE_DIR`
  boundary only — no behavior change.
- Ship `scripts/backup.sh` / `scripts/restore.sh` covering all three state
  domains (PostgreSQL dump, `WH_STATE_DIR`, workspace volumes/disks) with a
  documented restore drill; replaces the prose-only backup section.
- Decide (ADR, Batch 11) whether assets move to PostgreSQL `bytea` later;
  default answer is no — filesystem + backup script is proportionate.

**Acceptance:** backup/restore drill on a throwaway instance restores
accounts, workspaces, and native history; restore refuses to run against a
non-empty target without an explicit flag.

## Batch 11 — Docs, ADRs & release hygiene · size S (~1–2 days, trails each batch)

_Status: done 2026-12-17 (ADRs 0001–0005, release checklist, program completion notes). Writing ADR 0003 also surfaced and fixed a Batch 4 flaw: the registration snapshot — which carries decrypted VPN auth — was written with default (world-readable) permissions; it is now created owner-only (0600) atomically, with a regression test._

- `docs/adr/` with short records for: C#+TS split rationale, sbx-tunneled
  `**` tradeoff, runtime registration persistence, contract codegen,
  fail-closed DNS stance. One page each; supersede, don't rewrite.
- Per-batch `CHANGELOG.md` entries and `docs/architecture.md` updates
  (AGENTS.md requirement) land _in_ each batch, not at the end.
- Release checklist: gates, template/image rebuild order, rotation runbook
  reference, rollback tags.

## Batch 12 — CSS unification & Conversation remainder · size M (follow-up to Batch 6)

_Status: done 2026-12-17. The base/theme/files/changes `@layer` stack is retired: `styles-entry.css` is now a single cascade by source order (the same precedence the layer order produced), design tokens are merged into one `:root` in `styles.css` (theme values, which already won under layering), and the duplicate theme `:root` block is deleted. Verified by computed-style probes (13 tokens + 10 component classes identical before/after) and screenshots at desktop/mobile. This removes the class of bug where a later layer silently beat higher-specificity base rules (the Batch 6 notice bug). `ContextControl` also moved out of `chat.tsx` into `chat-context.tsx` (with `downloadText`); the remaining `Conversation` component (~1,870-line file) is one cohesive stateful component whose splitting would need extensive prop drilling for little gain, so it stays._

## Batch 13 — OpenAPI metadata & generated operation types · size M (follow-up to Batch 3)

_Status: done 2026-12-17. All API-layer registrations carry `Produces`/`Accepts` metadata (local extensions emitting the standard metadata interfaces); registrations go through the typed minimal-API overloads via a `Delegate` cast and handlers take typed path parameters, which is what makes the built-in generator document them (Swashbuckle was evaluated and rejected — see ADR 0006). `scripts/generate-openapi.sh` boots the real API against a throwaway PostgreSQL, and `pnpm contracts:openapi` derives `src/shared/generated/api-types.ts` — both artifacts committed, CI drift-checked, and operation responses asserted against the zod schemas. Proxy passthrough and dynamic responses stay schemaless by design. See ADR 0006._

## Batch 14 — CI runtime smoke & data-layer completion · size S (follow-up to Batches 4/6)

_Status: done 2026-12-17. The `runtime-smoke` CI job builds the workspace
image and runs `scripts/smoke-runtime.sh` (real container lifecycle) on every
push/PR, closing the gap where browser e2e only exercises the TypeScript
fixture runtime. `useResource` gained a deps key + promise-returning refresh
and now also backs the Usage page (replacing its bespoke race-guard logic);
Activity/admin pages keep their bespoke loaders (interval polling and
multi-fetch flows)._

## Batch 15 — Typed API client adoption · size M (follow-up to Batch 13)

_Status: done 2026-12-17. The browser's hand-rolled `portalRequest` helper is
replaced by an `openapi-fetch` client typed against
`src/shared/generated/api-types.ts` at the account-API call sites
(admin, auth, operations, settings, VPNs, workspaces, portal shell), with an
`unwrap` helper preserving the `{error}` envelope semantics and zod parsing
still applied to responses. Schemaless proxy pass-through routes (workspace
files/git/chat/terminals forwarded to the runner) keep a renamed raw helper
and stay out of the OpenAPI document. Enabling this required completing the
Batch 13 metadata work: empty-body POSTs gained `Accepts<EmptyRequest>` and
handlers now take typed `string` path parameters so generated operations
carry real path parameters instead of `path?: never`._

## Batch 16 — File-size budget: split remaining oversized files · size M (Definition-of-Done sweep)

_Status: done 2026-12-18. Every file over the ~800-line budget except
`chat.tsx` (documented exception above) is split along existing seams with
no behavior change: C# partials (`DockerWorkspaceRuntime` →
Vpn/Lifecycle/Internals/Types, `SbxWorkspaceRuntime` →
Sandbox/Network/Lifecycle/Internals, `RuntimeEndpoints` → Chat/Bridge,
`WorkspaceEndpoints` → Vpns/Lifecycle/Migration/Sessions — member text
moved verbatim, verified by line-multiset comparison), and web modules
(`portal.tsx` → `account-home`/`new-session-dialog`/`workspace-page`,
`settings-page` providers → `settings-providers`, global extension editors
→ `extensions-global`, tree/viewer → `file-viewer`, runner prompt builders
→ `session-prompt`). One source-text test now reads all
`DockerWorkspaceRuntime*` partials._

## Batch 17 — Conversation detachable units (chat.tsx remainder) · size S–M (follow-up to Batch 16)

_Status: done 2026-12-18. `chat.tsx` 1,874 → ~1,635 lines by extracting the
units that don't need JSX prop drilling: draft store/types/notification
preferences (`chat-drafts.ts`, also now the import source for
`ConversationDrafts`/`createConversationDraft`), attachment intake as a
`useChatAttachments` hook (`chat-attachments.ts`), and history fetch +
search state/logic as `useChatSearch` (`chat-history.ts`; the abort ref
stays component-owned and is passed in, so effect cleanup semantics and
the exhaustive-deps lint are unchanged). The remaining `Conversation`
state/effects/render stays as one cohesive component._

## Batch 18 — Audit safety quick wins (Batch A of the 2026-12-18 full audit) · size M

_Status: done 2026-12-18. Fixes from the five-slice audit: sbx in-place
upgrade no longer destroys the only home copy (archive preserved beside
the runtime socket on failure, retry resumes from it, runner readiness
verified before success); VPN kill-switch conntrack accept scoped to
`--ctdir REPLY` so tunnel-established flows cannot leak via the veth when
the tunnel drops, and DNS allows pinned to port 53 (provider DNS also
`-o tun0`); runner gains a global error handler (generic 5xx, Zod → 400)
and extension/probe routes stop returning raw `error.message`;
`SealedSecrets` fails closed (`v1:` prefix, strict open; legacy sealed and
multiline plaintext accepted, other undecryptable values throw) with
legacy-migration and credential-rotation writers aligned;
`useResource` honors its deps key (Usage filters reload again); portal
contract shape assertions are now enforceable (`Record<string, true>` —
mutation-verified), which exposed and fixed a mis-paired assertion
(`AdminAccountRow` → `AdminAccountDto`) and removed the dead
`AdminAccountRow` contract-gen root. Remaining audit items are batched as
19 (gateway/billing), 20 (tests/CI/ops), 21 (frontend polish)._

## Batch 19 — Gateway/billing hardening (Batch B of the 2026-12-18 full audit) · size L

_Status: done 2026-12-18. Gateway settlement can no longer strand or skip
charges: every post-send failure path settles (metered usage or the
reservation — client aborts at stream-open, body IOExceptions, header/body
timeouts, oversized bodies), settlement DB failures are counted
(`settlementFailures` metric, Diagnostics card) and logged instead of
swallowed, and non-streaming body reads use an idle deadline reset per
chunk instead of a 30s total deadline (header deadline 30s → 120s).
Reservations are sized from model prices × requested/default max output
tokens plus a capped input allowance (floored at the old flat $0.25), and
`ReserveAsync`/`SettleAsync` reject negative amounts. The API no longer
resets reservations at startup (gateway-only; an API restart previously
zeroed in-flight reservations), and instead sweeps orphaned model-workspace
rows. Workspace deletion removes gateway credential/spend rows in the same
transaction, and gateway authentication now requires the workspace to
exist. Login throttling is keyed per (source, username) with a separate
per-source ceiling and per-source concurrency cap (new unit tests).
Account-owned provider URLs are SSRF-validated at save, at provider-test
time (DNS resolution, redirects disabled), and again at gateway send time
(operator catalog exempt; loopback/RFC1918 local providers remain possible
behind the explicit WH_ALLOW_PRIVATE_PROVIDER_URLS=1 operator opt-in);
streaming paths in gateway and runtime bridge
gain per-read idle deadlines. Tool-archive uploads spool to a temp file
instead of double-buffering up to 2 GiB in RAM, and global-tools-sync body
limits are metadata-sized (4 MiB) in runtime and runner instead of
archive-sized. Remaining audit batches: 20 (tests/CI/ops), 21 (frontend)._

## Definition of done (whole program)

- All gates green on `main`; every batch's acceptance criteria demonstrated
  in CI or a recorded live verification.
- No file over ~800 lines in `src/web`, `src/runner`, or `backend/src` outside
  generated code and migrations.
- Contracts have a single source; CI fails on drift.
- A fresh operator can install, start, rotate secrets, back up, restore, and
  upgrade workspaces using only shipped scripts/units/runbooks.
- `docs/architecture.md` describes the system as built, including the known
  sbx-tunneled limitation, with ADRs for each deliberate tradeoff.

## Explicit non-goals

- No rewrite of the process split (API/runtime/gateway separation is a security feature).
- No multi-host placement, Kubernetes, or public-internet exposure model.
- No replacement of native harness history with a webharness transcript.
- No language migration in either direction (see Batch 3 for the contract remedy).
- No new harnesses in this program (product roadmap M5 governs that).
