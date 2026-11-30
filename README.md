# Workspace Harness

A chat-first browser interface for coding-agent harnesses with streamed responses, tool cards, approvals, cancellation, native history, capability-gated controls, interactive workspace terminals, browser notifications, Git changes, an authenticated installable app shell, Docker workspaces, and invite-only accounts. The current harnesses are **Oh My Pi** over ACP, **OpenAI Codex** over native App Server JSON-RPC, and **Claude Code** through the official Agent SDK. The runner, not the browser or web API, owns live sessions, terminals, and child processes; public harness descriptors never expose commands, image names, paths, or credentials.

The account **Settings** page owns global configuration. **Interface & Behavior** preferences are browser-local and work with every harness: tool cards can start collapsed, thinking can start expanded, running or finished activity can fold into a **Process** row, tool rows can stay outside that fold, folding can be disabled entirely, completion tones can be enabled, and active-run submits default to steering or queued follow-up. Tool safety, reasoning, compaction, learning, and retry defaults are account-scoped and synchronized to every workspace the account owns. Harness-only controls live under a separate harness tab; **Oh My Pi** contains Bash approval override, OMP's compaction method order, and OMP's memory backend. Native controls are declared by the runner rather than hard-coded in the browser. Writes are rejected while any affected workspace has active work, then idle sessions reconnect so the new policy takes effect. OMP 19.2.1 has no native registry settings for extension authorization, memory scope, recall-on-start, or retaining completed turns, so the UI does not present ineffective controls for them.

The account sidebar groups sessions under collapsible workspaces on desktop and mobile. Collapse state is browser-local and survives reloads; opening or creating a session expands its workspace. The interface follows ompweb's **OMP Midnight** identity: black `#000000` surfaces, `#0A0A0C` panels, restrained `#EC5BAB` primary accents, and separate semantic colors for status and tool meaning across navigation, transcripts, the composer, files, Git changes, and settings.

Account session links support bookmarks, reloads, browser Back and Forward, and a tab strip for switching among the current workspace's sessions. Draft text is restored from tab-scoped `sessionStorage`; attachment bytes remain memory-only and disappear on reload. Empty composers recall the latest user prompt with Arrow Up.

Chats open on their latest messages. Scroll to the top or select **Load earlier messages** to page back. **Search stored history** also finds messages you have not loaded. A floating **Latest** control appears when streaming continues above the fold. Transcript actions copy rendered plain text or original Markdown, and user messages can be restored into the composer. Select a workspace file in a tool card to open it in the file panel. If the harness supplies a line number, the viewer opens the source at that line.

Type `/` in an empty composer to open the harness-provided command picker. Type `@` followed by a path fragment to search bounded workspace-relative file paths. Both menus support Arrow keys, Enter or Tab, and Escape. The runner augments OMP's ACP command list with OMP's read-only command-source metadata, yielding **Built-in**, **Prompts**, and **Skills** groups without classifying names in the browser; unknown or absent sources remain under **Commands**. The composer also supports fullscreen editing, file drag-and-drop, pasted clipboard images, and inline image thumbnails.

Model definitions declare image input, context-window size, and maximum output tokens explicitly. The model gateway publishes those capabilities through OpenAI discovery metadata, so OMP receives the configured token limits and `input: ["text", "image"]` only for models marked **Image input**. In accounts mode the composer checks the active session model before accepting an image; text-only models keep document attachments but reject images with a clear message. Custom provider models expose **Token limits**, pricing, reasoning, and image capability in **Settings → API Keys & Providers**. The context popover uses configured capacity when live usage is unavailable, but never invents consumed tokens or a percentage. OMP ACP usage updates remain authoritative for live context and cost; both adapters expose elapsed turn duration. Live subagents open a detail dialog with the bounded progress/result metadata supplied by their native protocol.

The session activity panel groups native tasks and subagents by running, completed, and failed state, exposes status/agent filters, keeps failures visible, and opens bounded agent details in a responsive side panel. The account-level **Activity** page aggregates active tasks and subagents across authorized workspaces and sessions, including native priority, dependency/blocker, parent-agent, current-step, tool, progress, and runtime fields when supplied. Missing native metadata is shown as unavailable rather than inferred. OMP ACP does not expose direct per-subagent control methods, so cancel, steering, retry, and reprioritization remain disabled; the existing whole-turn cancel and active-turn steering controls are unchanged. A context ring beside the composer opens live context use, up to 100 turn summaries, session totals, account/workspace spend where available, JSON/CSV export, and native compaction when the active harness advertises `/compact`; unavailable context data is never inferred. A user-message action creates a fresh native session in the same workspace and seeds only that message into its unsent browser draft; transcript history is never replayed.

Each workspace exposes its pinned managed Skills/MCP catalog directly in the conversation under **Managed Skills & MCP → Manage extensions**. The inline editor enables or disables reviewed bundle presets and tests enabled MCP definitions without a second workspace selector. The same workspace-scoped panel keeps the pinned version, enabled count, and explicit **Back up & upgrade** or **Roll back** actions when the image offers a newer bundle version. Extension changes are rejected while any session is active, so a saved selection applies to the next session and adopting a newer bundle remains explicit.

The account navigation also exposes authenticated **Activity**, **Diagnostics**, **Usage**, and **Tests & builds** pages. Diagnostics reports only redacted service state and fixed version/image identifiers. Persistent usage stores timestamp, workspace, model, token counts when providers supply them, and cost—never prompts or tool content—and supports filtering, budget thresholds, retention deletion, and explicit export. Tests and builds run only the fixed runner catalog (`test`, `typecheck`, `lint`, `build`), retain bounded output plus source locations, and compare the latest result with the previous run; there is no browser shell or automatic retry.

Managed bundle upgrades now preview manifest additions/removals/changes, require an idle workspace and explicit confirmation, copy the pinned bundle to a durable pre-upgrade backup, switch the pin atomically, probe enabled MCP presets, and roll back automatically on probe failure. A successful upgrade remains manually reversible to the recorded backup.

All harnesses expose the active account model in the composer. OMP changes its ACP session option; Codex updates the current native thread; Claude Code applies its Agent SDK model selection to subsequent turns. Codex and Claude model choices are session-scoped, persist across workspace restarts, and are disabled while a turn or approval is active. OMP and Codex list only OpenAI-compatible providers; Claude lists only Anthropic Messages providers.

The conversation toolbar opens a real PTY terminal in the workspace side panel. The runner chooses the fixed workspace directory and shell; the browser can send only terminal bytes, dimensions, and a server-issued terminal ID. Up to four running terminals are allowed per workspace. A bounded in-memory scrollback supports reconnect while the runner lives; output is not persisted, and workspace stop or runner shutdown terminates every shell. Account authorization is checked for opening, reconnecting, writing, resizing, and closing a terminal. The terminal has no host access beyond the existing workspace container boundary and receives no provider credentials.

**Loopback by default.** The API binds `127.0.0.1`; set `WH_API_HOST` (for example `0.0.0.0`) to serve the built app on the LAN for live testing. Do not expose either mode through a reverse proxy or tunnel beyond your network. Local mode has no login and runs tools with the runner's OS permissions. Accounts mode is for trusted collaborators, not public hosting or hostile multi-tenancy.

## Requirements

- Linux or macOS with Unix-domain sockets.
- Node.js 24 and pnpm 10.32.1. The examples use Corepack; replace `corepack pnpm` with `pnpm` if it is already installed at the pinned version.
- The account workspace image pins `bun@1.4.5`, `@oh-my-pi/pi-coding-agent@19.2.1`, the official `@openai/codex@0.172.0` CLI, `@anthropic-ai/claude-code@2.1.332`, and Debian `chromium` plus its driver and fonts. Workspace containers run as uid 1000 with `--cap-drop ALL`, so the Chromium setuid/userns sandbox cannot work: `/usr/local/bin/{chromium-browser,chrome,google-chrome,google-chrome-stable}` wrappers always add `--no-sandbox --disable-dev-shm-usage`, `CHROME_PATH` and `PUPPETEER_EXECUTABLE_PATH` point at them, and each container gets `--shm-size=${WH_WORKSPACE_SHM_MB:-1024}m` instead of Docker's 64 MiB default. Installing system packages at runtime needs root, so anything requiring native libraries belongs in the image, not in a workspace shell.

## Start local mode

```sh
corepack pnpm install --frozen-lockfile
corepack pnpm build
```

First configure an omp model in the CLI, for example via `/login` followed by `/model`. For an isolated profile set `PI_CODING_AGENT_DIR` when configuring omp and point `WH_AGENT_DIR` at the same directory when starting the runner. The equivalent native files are `models.yml` for [custom providers](https://omp.sh/docs/custom-models) and `config.yml` for [model roles](https://omp.sh/docs/roles).

In one terminal, from the repository root:

```sh
WH_WORKSPACE=/absolute/path/to/a/trusted/project corepack pnpm start:runner
```

In a second terminal:

```sh
corepack pnpm start:api
```

Open <http://127.0.0.1:4310>. For hot reload, also run `corepack pnpm dev` and open <http://127.0.0.1:5173>. Enter submits the composer; `Shift+Enter` inserts a newline. The paperclip attaches up to four files of 2 MB each; text, images, and binary resources are sent to omp through ACP. Sent attachments remain in the current tab for inline image, text, audio, video, and PDF previews plus downloads; after reload the transcript retains metadata only. Thinking and tool calls appear as expandable transcript blocks with tool input, output, status, and affected paths. Live task plans and subagent status appear above the composer while work is active. The ompweb-style right panel provides a live, automatically refreshing workspace tree, source view with line numbers and wrapping, rendered Markdown/GFM and HTML previews, image/audio/PDF/DOCX previews, and file downloads. Text previews are capped at 256 KB; image and document previews at 10 MB. Downloads stream the original file without a preview-size cap. Every path remains confined to the canonical workspace root. Local mode keeps one conversation for compatibility. Closing a tab or restarting the API does not end a turn. Restarting the runner ends the live turn; the next runner loads the history saved by omp.

To run the pinned omp without a global installation, use the following in place of the runner command (after installing the pinned packages the first run needs network access):

```sh
WH_WORKSPACE=/absolute/path/to/a/trusted/project \
  npm exec --yes --package=bun@1.4.5 --package=@oh-my-pi/pi-coding-agent@19.2.1 \
  -c 'corepack pnpm start:runner'
```

| Variable       | Default and behavior                                                                                                                                                           |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `WH_WORKSPACE` | Runner working directory; defaults to the launch directory.                                                                                                                    |
| `WH_OMP_BIN`   | Executable used by the runner; defaults to `omp` on `PATH`.                                                                                                                    |
| `WH_AGENT_DIR` | Optional omp agent directory; otherwise omp uses its native configuration.                                                                                                     |
| `WH_STATE_DIR` | `.workspace-harness` relative to launch directory. Both processes must use the same directory. It must be owned by the operator and have mode `0700`; keep socket paths short. |
| `WH_API_PORT`  | `4310`. If changed, set it for both the API and Vite.                                                                                                                          |
| `WH_API_HOST`  | `127.0.0.1`. Any valid IP address; `0.0.0.0` serves every interface on the LAN. Only the API moves; runner and runtime sockets stay private.                                   |
| `WH_MCP_FILE`  | Optional operator-owned JSON file with an array of ACP MCP entries. See [configuration](docs/architecture.md#skills-and-mcp).                                                  |

## Start accounts mode

Use Linux with a working Docker Engine and CLI. M2 also requires PostgreSQL and runs the native Workspace Harness model gateway as a separate process. `compose.yml` provides PostgreSQL; provider traffic and secrets stay in the gateway process, never the browser or workspace containers. Workspace containers run without CPU, memory, or process limits; they use whatever the host offers. Each account workspace starts with one named session. **New Session** prompts for a name, adds another independent omp conversation, and lets turns run concurrently in the same workspace. Opening a stopped session leaves its composer available, and the first submitted prompt starts the container and waits for that session's omp process. The runtime stops running workspaces that have been idle longer than `WH_IDLE_STOP_MINUTES` (default `30`; `0` disables the global policy) only when that workspace's **Auto-stop when idle** setting is enabled; new workspaces enable it by default. A workspace is never stopped while it has a live SSE stream, an open action, a running turn, or a pending approval. Sessions can be renamed, archived and restored from the sidebar, or deleted outright; deletion removes the omp-native session file, its artifacts, and its gateway history rows, while archiving keeps the transcript restorable without a live runner. Opening a session automatically pages through its complete native transcript and merges the runner's live tail without duplication; stored-history search remains available. The right panel's **Changes** tab shows staged and unstaged Git state plus bounded per-file diffs. The top-bar bell explicitly enables browser notifications for hidden tabs; only approval-required and turn-finished state changes are announced, without prompt or tool contents. Authenticated users can install the app shell; offline mode serves only static shell assets, never API responses, cookies, workspace files, or transcripts.

```sh
export WH_POSTGRES_PASSWORD='replace-with-a-long-random-password'
docker compose up -d postgres
docker build -t workspace-harness:local .
export WH_STATE_DIR="$PWD/.workspace-harness/accounts"
export WH_RUNTIME_SOCKET="$WH_STATE_DIR/runtime.sock"
export WH_WORKSPACE_IMAGE="$(docker image inspect --format '{{.Id}}' workspace-harness:local)"
export DATABASE_URL="postgresql://workspace_harness:$WH_POSTGRES_PASSWORD@127.0.0.1:5432/workspace_harness"
export WH_GATEWAY_SECRET='replace-with-at-least-32-random-bytes'
export WH_CREDENTIAL_KEY='different-at-least-32-byte-encryption-key'
export WH_MODELS_FILE="$PWD/models.gateway.json"
export WH_IDLE_STOP_MINUTES=30
export WH_WORKSPACE_SHM_MB=1024
export WH_WORKSPACE_CAP_ADD=ALL
export WH_WORKSPACE_DEVICES=/dev/net/tun
export WH_WORKSPACE_USER=0:0
export WH_WORKSPACE_SECURITY_OPTS='no-new-privileges=true,apparmor=unconfined'
export WH_WORKSPACE_EXTRA_MOUNTS='/var/run/docker.sock:/var/run/docker.sock'
corepack pnpm accounts:bootstrap admin
```

Create `models.gateway.json` as the operator-provided starter catalog. Every provider declares `apiFormat` as `openai` or `anthropic`. Accounts may also add their own OpenAI-compatible or Anthropic Messages providers and models in **Settings → API Keys & Providers**. The checked-in starter file includes both OpenAI and Anthropic model definitions but no credentials; verify model IDs and pricing before deployment.

```json
{
  "providers": [
    {
      "id": "openai",
      "name": "OpenAI",
      "baseUrl": "https://api.openai.com",
      "apiFormat": "openai",
      "auth": "api_key",
      "models": [
        {
          "id": "coding",
          "name": "Coding model",
          "upstream": "gpt-5.4",
          "reasoning": true,
          "efforts": ["low", "medium", "high"],
          "inputUsdPerMillion": 2.5,
          "outputUsdPerMillion": 15
        }
      ]
    }
  ]
}
```

With the same `DATABASE_URL`, `WH_GATEWAY_SECRET`, `WH_CREDENTIAL_KEY`, and `WH_MODELS_FILE` in the API, gateway, and operator CLI environments:

1. Run `corepack pnpm start:model-gateway` with `WH_MODEL_GATEWAY_HOST=127.0.0.1`.
2. Run `corepack pnpm start:runtime` with `WH_MODEL_GATEWAY_URL` set to a gateway address reachable from workspace containers. Do not use container loopback; use an operator-controlled bridge address or DNS name.
3. Run `WH_ACCOUNTS=1 corepack pnpm start:api`.

Logged-in accounts manage providers in **Settings → API Keys & Providers**. They can connect starter-catalog providers or add custom endpoints. A custom provider defines its API format, base URL, optional key, models, upstream IDs, reasoning effort levels, and per-million-token prices. Credentials are encrypted with `WH_CREDENTIAL_KEY` before PostgreSQL storage and never returned to a client. Custom provider definitions and models are account-scoped. OMP and Codex workspaces can use only `openai` providers; Claude Code workspaces can use only `anthropic` providers. If an account's default has the wrong format, the workspace starts with the first connected compatible model without changing the account default.

The private gateway forwards Claude Code requests as Anthropic Messages at `/model-gateway/v1/messages`, preserving `anthropic-*` capability headers, streaming bodies, retry headers, and upstream error bodies while replacing only the public model ID and provider credential. `/v1/messages/count_tokens` is forwarded when the upstream supports it. Claude Code receives only its deterministic workspace credential through `ANTHROPIC_AUTH_TOKEN`; provider keys remain in the gateway process.

Workspaces require a display name when created. Account passwords are length-capped at 256 characters but have no minimum length or complexity policy. Admins manage optional lifetime USD budgets, account disable, and audit. Every workspace receives only a deterministic scoped gateway credential. The image ships no provider credentials. Changing the workspace image does not overwrite existing workspace volumes or native harness history.

The portal publishes a validated harness catalog. Workspace creation supports **Oh My Pi** (`omp`, ACP), **OpenAI Codex** (`codex`, App Server), and **Claude Code** (`claude`, Agent SDK). Codex exposes the native App Server-backed `/compact` and `/review` commands; TUI-only commands remain unavailable in the browser. Claude Code supports text, image, PDF, and text-document prompts, files, native tool approvals, cancellation, notifications, slash commands, model selection, and native history. It does not advertise live steering or OMP settings. Commands, binary paths, environment variables, container images, gateway credentials, and provider keys remain operator-side.

`WH_NETWORK` defaults to `none`. Set it to `bridge` for a separate bridge per workspace, or to an operator-created user-defined bridge name to reach a service on that network. A shared bridge permits network access between its peers; it is not account isolation. Do not attach a workspace to a network containing services its owner should not be able to reach. No workspace ports are published. Each workspace has its own unprivileged container and named volume; workspace files and native omp history remain in that volume after stop or container replacement. Containers still share the host kernel, so this is operational separation for trusted collaborators, not hostile multi-tenant isolation.

## Default Skills, MCP servers, and Tools

The workspace image ships four reviewed document Skill sources: `docx`, `pdf`, `pptx`, and `xlsx`. In accounts mode the API packages each source as a validated ZIP and seeds it into every account's durable **Global Skills** library. They are not standalone entries in the workspace defaults manifest. The image also pins the native, Python, and Node dependencies used by those Skills, including LibreOffice, Poppler, Pandoc, ImageMagick, Tesseract, the OOXML/PDF Python libraries, and document-generation Node packages.

Owners manage account-global Skills under **Settings → Global Integrations → Global Skills**. Dropping a ZIP or using **Choose ZIP** installs that Skill account-wide into every existing OMP, Codex, and Claude Code workspace. Newly created workspaces receive the complete current global library before creation returns. Removing a Skill removes it from the account library and every workspace. The four preloaded document ZIPs appear in the same list and can be removed like custom ZIPs.

The same settings page has a separate **Global MCPs** section. MCP servers use the same upload model as Skills but a distinct package contract: drop a ZIP or choose one, enable or disable it globally, and remove it from every workspace. An MCP ZIP contains a root `mcp.json` plus its server files; `mcp.json` declares `id`, display `name`, `description`, compatible `harnesses`, and a safe relative executable `entry`. Uploaded code is treated as trusted and runs inside compatible workspaces. **PubMed** is preloaded through this exact ZIP contract and enabled by default for OMP and Claude Code; its pinned `@cyanheads/pubmed-mcp-server` runtime dependency remains baked into the image. Applying the global MCP selection synchronizes every existing workspace, and new workspaces receive the current packages before creation returns. Codex is excluded until its adapter consumes runner-managed MCP definitions.

A Skill ZIP must contain one root `SKILL.md`—directly or inside one wrapper directory—with `name` and `description` frontmatter; names use lowercase letters, digits, and hyphens. Archives are persisted under the operator-owned account state directory. ZIP input is capped at 6 MiB in the browser, 200 files, 4 MiB per expanded file, and 16 MiB expanded total; absolute paths, traversal, empty path segments, malformed metadata, and symlinks in preloaded sources are rejected. Treat every Skill as trusted code.

MCP ZIPs use the same 6 MiB upload, 200-file, 4 MiB-per-file, and 16 MiB-expanded limits as Skill ZIPs. Absolute paths, traversal, missing entry files, malformed manifests, and symlinks in preloaded sources are rejected. The browser never chooses host commands, absolute paths, environment variables, or credentials; only files inside the validated package can become the executable entry.

The third account-global surface is **Global Tools**. Every Tool—including preloaded IDA—is a durable account ZIP with root `tool.json` metadata (`id`, display name, description, version, declared command names/paths, and an optional setup executable) plus its payload. The API seeds reviewed directories as ZIPs, stores uploads unchanged, mounts only that account's ZIP library read-only into its workspace containers, and asks the runner to extract and activate the enabled set atomically in the durable workspace volume. Setup is trusted package code, executes once for each archive hash, and must produce every declared command. Commands are linked into `~/.workspace-harness/bin`, which is on `PATH` for OMP, Codex, Claude Code, and workspace terminals. The panel uploads Tool ZIPs as raw `application/zip` bytes; `WH_TOOL_MAX_BYTES` defaults to 2 GiB and cannot exceed 2 GiB.

**IDA Pro 9.4** is the preloaded x64 Linux Tool ZIP. It contains only the x64 installer, patched `libida.so`/`libida32.so`, `idapro.hexlic`, `tool.json`, and `setup.sh`. The workspace runner performs the unattended installation, applies the bundled patch and license, writes the vendor-supported `EULA 90` acceptance record into the persistent workspace home, deletes the installer payload after setup, and exposes `ida` and `idat`. Arm Linux, macOS, Windows, and miscellaneous server payloads from the supplied bundle are excluded.

Every Global Skill, Global MCP, and Global Tool row has a **Download** action that returns its account ZIP with authenticated, no-store attachment headers. The downloaded ZIP is the same durable package used for workspace synchronization and can be re-uploaded after removal.

The workspace defaults bundle remains versioned for workspace-specific MCP presets and other reviewed extensions. For a changed bundle, copy `defaults/v2` to a new versioned directory, update its `manifest.json`, then select that version when building:

```sh
docker build --build-arg WH_DEFAULT_BUNDLE_VERSION=<version> -t workspace-harness:local .
```

Bundle selection is pinned per workspace and upgraded explicitly while idle. Global Skills are independent of bundle upgrade and rollback.

### Custom workspace images

Every account workspace can derive its own immutable image from the pinned
Webharness base image. Open **Workspaces → Image** to edit its Dockerfile,
optionally attach a ZIP build context, and either build without interruption or
build and restart the workspace. Successful builds are addressed by image
digest and retained in the workspace history for later activation or rollback.
Reset recreates the container from the operator-configured base image.

Image changes never replace the named `/home/node` volume, so workspace files,
native harness history, installed Global Tools, and workspace state survive.
Files under other container paths belong to the image and must be declared in
the Dockerfile. Build context ZIPs are limited to 2000 files and 64 MiB after
expansion. Builds execute trusted Dockerfile instructions on the runtime host;
this feature has the same trusted-operator threat model as host access.

Use the Dockerfile for packages and system files. Put recurring startup logic,
such as VPN and kill-switch initialization, in an executable copied by the
image and invoke it from the derived image's entrypoint before the standard
runner. A failed build leaves the current container unchanged. If a built image
does not become ready, the runtime attempts to restore the previously active
image automatically.

## Checks

```sh
corepack pnpm format
corepack pnpm lint
corepack pnpm typecheck
corepack pnpm test
corepack pnpm build
corepack pnpm exec playwright install chromium
npm exec --yes --package=bun@1.4.5 --package=@oh-my-pi/pi-coding-agent@19.2.1 \
  -c 'corepack pnpm test:e2e'
```

Playwright starts the actual API, runner, and omp in new temporary directories. A deterministic loopback OpenAI-compatible provider and MCP fixture drive the tests; no external model credentials or paid requests are needed. `WH_CHROMIUM` can point to an existing Chromium binary. Playwright stores approval screenshots and failure diagnostics in `test-results/`.

Account browser tests exercise the real API and a test-only runtime fixture. For the separate Docker lifecycle and native chat integration test, run `WH_DOCKER_TEST=1 node --test tests/runtime-docker.test.ts` on a Linux Docker host. CI runs this explicitly.

CI also runs Codex 0.172.0 and Claude Code 2.1.332 against the real private gateway and deterministic loopback providers. Both smoke tests prove streaming and native-session recovery without external credentials or paid requests. To run them locally:

```sh
WH_CODEX_SMOKE=1 npm exec --yes --package=@openai/codex@0.172.0 -- \
  node --test --test-name-pattern='real Codex' tests/model-gateway.test.ts
WH_CLAUDE_SMOKE=1 npm exec --yes --package=@anthropic-ai/claude-code@2.1.332 -- \
  sh -c 'PATH="$PATH" node --test --test-name-pattern="real Claude Code" tests/model-gateway.test.ts'
```

See [architecture and protocol](docs/architecture.md), [roadmap](docs/roadmap.md), and [repository rules](AGENTS.md).
