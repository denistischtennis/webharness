# ADR 0004: Generate TS contract types from C# DTOs; keep zod hand-owned

Status: Accepted (Batch 3 of the refactor program, 2026-12-17)

## Context

Browser-facing DTOs exist twice: C# records in `WebHarness.Contracts` and
hand-written zod schemas in `src/shared/portal.ts` / `session.ts`. Drift
between them caused real bugs (e.g. unset token limits serialized as `null`
where the browser schema expected omission). Full OpenAPI generation was
considered and rejected for now: the minimal-API endpoints carry no response
metadata (`Produces<T>`), so an accurate OpenAPI document would require
annotating every route before generation means anything.

## Decision

- `backend/tools/WebHarness.ContractGen` reflects over an explicit allowlist
  of response DTO records and emits `src/shared/generated/contracts.ts`
  (interfaces only). Output is byte-stable (verified: generator output ==
  committed file == Biome format), and CI regenerates it and fails on drift.
- The zod schemas stay hand-owned runtime validators: they carry refinements
  (enums, patterns, bounds), defaults for rolling-deploy tolerance, and
  legacy-payload normalization that C# records do not express.
- Drift is enforced at compile time instead: `tests/portal-contract.test.ts`
  asserts field-set equality between every generated interface and its
  zod-inferred counterpart, plus exact-type checks for plain scalar fields.
  Adding/removing/renaming a DTO field breaks `tsc` until the zod side is
  updated. Intentional divergences (enum narrowing, optional-vs-nullable
  token limits) are documented at the assertion site.
- Request DTOs are not generated: they are inputs validated at both ends,
  and their zod shapes carry defaults/strictness the records don't model.

## Consequences

- The most common drift class (field add/remove/rename) is now a compile
  error; semantic drift (a field quietly changing meaning) remains a review
  concern, as before.
- A generated fetch client and endpoint-level OpenAPI metadata remain
  possible follow-ups, gated on annotating endpoints with response types.
- The `?schema=2` portal shim was retired in the same batch: the version
  stamp (Batch 1) detects shell/API skew directly, which is what the shim
  was approximating.
