# Security policy

## Supported versions

webharness is currently pre-1.0 and supports the latest commit on `main`. There
is no long-term support branch or published security-update schedule yet.

## Reporting a vulnerability

Do not open a public issue with exploit details, credentials, private prompts,
or workspace data. Use GitHub's private vulnerability reporting for this
repository when available. If private reporting is unavailable, contact the
repository owner through a private channel listed on their GitHub profile.

Include:

- affected commit or version;
- deployment mode (local or accounts);
- reproduction steps with secrets and user data removed;
- expected and observed trust-boundary behavior;
- practical impact;
- suggested mitigation, if known.

## Security assumptions

webharness is a self-hosted tool for trusted operators, collaborators, agent
harnesses, and workspace code.

- Local mode has no authentication and runs agent tools with the runner's OS
  permissions.
- Accounts mode authenticates users and separates workspaces, but Docker
  containers share the host kernel.
- Broad capabilities, TUN devices, custom Dockerfiles, uploaded executable
  packages, or a mounted Docker socket can make a workspace equivalent to host
  administration.
- The current architecture is not a hostile multi-tenant sandbox.
- The API binds to loopback by default and should not be exposed directly to the
  public internet.
- Provider credentials belong in the authenticated account API and private
  gateway, never in images, workspaces, logs, issues, or test fixtures.
- Native harness history remains authoritative; named Docker volumes are
  persistence, not backups.

For untrusted tenants, add an external VM or microVM isolation boundary and
restrict network access independently of webharness.

See [Architecture](docs/architecture.md) and
[Accounts-mode deployment](docs/deployment.md) for the full boundary and
operational guidance.
