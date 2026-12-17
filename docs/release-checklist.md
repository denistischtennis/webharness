# Release Checklist

For operators shipping a webharness update to a live installation. Most of
this is automated by `scripts/upgrade.sh`; the manual steps remain for
auditing and for foreground (non-systemd) deployments.

## Before

1. **Back up**: `scripts/backup.sh --output /path/to/backup --workspaces`
   (include prior git SHA from Diagnostics → Web/API version).
2. **Gates green** on the release commit:
   - `corepack pnpm lint && corepack pnpm typecheck && corepack pnpm test && corepack pnpm build`
   - `dotnet build backend/WebHarness.slnx -c Release`
   - `dotnet test backend/tests/WebHarness.Tests -c Release`
   - `dotnet test backend/tests/WebHarness.Runtime.Tests -c Release`
   - `corepack pnpm test:e2e` (requires the two builds above first)
   - `dotnet format backend/WebHarness.slnx --verify-no-changes --no-restore`
   - Contract drift: `dotnet run --project backend/tools/WebHarness.ContractGen -c Release --no-build && git diff --exit-code src/shared/generated/contracts.ts`

## Build & deploy

3. `scripts/upgrade.sh` — pulls (ff-only), installs, builds browser + C#
   backend, rebuilds `workspace-harness:local`, regenerates `version.env`,
   republishes into the checkout root, restarts gateway → runtime → API,
   and waits for `/readyz`.
4. If the pull touched `src/runner/**`, `Dockerfile`, or
   `scripts/sbx-template.sh`, rebuild the template (existing sandboxes keep
   the old snapshot until upgraded in place):
   `scripts/sbx-template.sh workspace-harness-sbx:local`
   (`upgrade.sh --template` does this inline.)
5. Verify:
   - `curl -fsS http://127.0.0.1:${WH_API_PORT:-4310}/readyz` → all true
   - Portal loads with **no** version-mismatch banner (UI top);
     Diagnostics shows matching API/Runtime/Web versions.
   - `scripts/smoke-runtime.sh --migrate` when runtime, runner, or gateway
     code changed.
6. Tag the release: `git tag -a vX.Y.Z -m "..." && git push origin vX.Y.Z`.

## Rollback

- Code: `git revert` the release commits (or check out the previous tag) and
  re-run `scripts/upgrade.sh`. Publish directories are overwritten in place,
  so rollback means rebuilding the previous publish outputs — the upgrade
  script does exactly that.
- Database: migrations are expand-first; the previous binary reads the new
  schema. If a migration ever needs contraction, restore from the pre-release
  backup (`scripts/restore.sh`) instead of downgrading in place.
- Sandbox template: `sbx template ls` keeps prior snapshots until pruned;
  pointing `WH_SBX_TEMPLATE` back is the template rollback. Existing
  workspaces are untouched by host rollbacks (they keep their pinned
  template/image until upgraded in place).
