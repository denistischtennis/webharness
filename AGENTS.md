# Repository rules

- Write code, UI copy, comments, documentation, and test names in English. Prefer explicit contracts and small modules.
- Use Node.js 24 and the pinned pnpm version from `package.json`. Commit `pnpm-lock.yaml` with dependency changes. Use `pnpm format`, `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm build`, and `pnpm test:e2e` before merging behavior changes.
- Keep the browser, API, and runner separate. Browser code imports public contracts only. Keep ACP transport and child-process lifecycle in the runner; the API must not launch omp or own live turns.
- Let omp own conversation history and execution. Never add a second durable transcript, automatically replay an uncertain prompt, or infer permission from browser state. Reject stale or duplicate approval replies on the runner.
- The API binds loopback by default and may be moved to a LAN address with `WH_API_HOST`; local mode has no login, accounts mode authenticates via session cookie. Never accept a workspace path or command from the browser; provider API keys are accepted only through the authenticated account API, encrypted server-side, and never returned to a client. Do not log prompts, raw tool data, tokens, or credentials.
- Validate external inputs at boundaries, use accessible controls, and verify visible changes in Chromium at desktop and mobile sizes.
- Add behavior tests for new paths and regressions. Use an isolated temporary directory and a loopback test provider for real-omp tests; do not require user credentials or call paid providers in CI. Simulated services belong only in tests.
- Update the README for operational changes and `docs/architecture.md` for boundary or lifecycle changes.
