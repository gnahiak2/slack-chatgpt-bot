# slack-chatgpt-bot

A Slack bot that runs OpenAI Codex 0.180.0 for each Slack user, using that user's own OpenAI API key, or their own "Sign in with ChatGPT" login for ChatGPT plan usage when enabled. It uses Bolt over signed HTTP (no Socket Mode), stores per-user state under `data/`, and, in Docker, runs each user's Codex process as a dedicated OS uid.

Things to know up front:

- Sign-in is by **OpenAI API key** by default. You can optionally enable **Sign in with ChatGPT** (`/chatgpt-login` → **Continue with ChatGPT**) for ChatGPT plan usage. This uses OpenAI's open-source Sign in with ChatGPT flow and is **off unless `CHATGPT_LOGIN_USERS` is set**. Each allowed Slack user connects their own ChatGPT account; everyone else uses an API key.
- **Review the terms before enabling ChatGPT login on a shared server.** Tokens are stored encrypted on this bot's server, which is run by someone else. OpenAI's [Sign in with ChatGPT Terms](https://openai.com/policies/sign-in-with-chatgpt-terms) currently call for token storage and a runtime that only the user controls, so using this helper on a shared bot may be against those terms. This project does not claim OpenAI approval of shared hosting. Users who cannot use it need their own API keys unless OpenAI approves shared hosting.
- **Configure `MODEL_PRICES`** for cost estimates and monthly budgets. Models without a price have unknown cost and do not count toward budget spend.
- The container image and the real OpenAI and Slack services have **not been tested yet**.

## What it does

Each Slack message starts a run in the user's own workspace. Codex streams progress into a live Slack reply, can call the bot's Slack, memory, scheduling, connector and Slack-account tools, and resumes a saved Codex session per user/channel/thread. The bot never gives Codex the user's OpenAI API key or ChatGPT access token: Codex talks to a loopback relay with a random per-run token, and the bot swaps that token for the requester's credential when forwarding requests. A run only ever uses the requester's own login (for scheduled runs, the schedule owner's login).

ChatGPT plan usage goes to `https://api.openai.com/v1` with that user's access token and is recorded in usage stats as ChatGPT plan usage with a notional cost estimate (not an API charge). Connecting a ChatGPT login replaces any stored API key for that user, and saving an API key replaces any ChatGPT login. On an upstream 401 the relay refreshes the ChatGPT token once and retries only if no response bytes were sent yet. Logout removes both kinds of login.

Features:

- DMs, mentions, thread replies, and an `auto` channel mode where a small Codex classifier decides whether to answer a top-level message.
- Live reply updates with a Stop button, per-thread queueing, session resume/reset, `!fork`, and attached Slack files (images passed inline; other files saved in the workspace).
- Per-user and per-channel model/effort preferences, channel instructions, monthly budgets, memory notes, scheduled runs, channel reference files, remote MCP connectors, bundled/workspace skills, and `!research` reports.
- Approval cards for risky writes, and a Slack App Home tab for preferences, connectors, the Slack account connection, usage, budgets, notes, schedules and reset.
- Optional per-user Slack account connection to Slack's hosted MCP server (`https://mcp.slack.com/mcp`), with read/write policy checks.

### Commands

Message commands (prefix `!`; a leading bot mention is stripped):

| Command | Purpose |
| --- | --- |
| `!help` | Show command help |
| `!model [name\|default]` | Show or set your model |
| `!effort [low\|medium\|high\|xhigh\|default]` | Show or set reasoning effort |
| `!stats [all]` | Show today, last 7 days and all-time usage for you and everyone |
| `!budget [<usd>\|off]` | Show your monthly budget, or set/disable a personal monthly limit |
| `!memory` | Show saved notes visible in this conversation |
| `!tasks` | List your scheduled tasks |
| `!configure` | Show this channel's settings (opens the configure flow) |
| `!mute` / `!unmute` | Mute or unmute the current thread |
| `!connectors` | List your remote MCP connectors |
| `!skills` | List available skills |
| `!knowledge list\|add <name> <text>\|remove <name>` | Manage channel reference files |
| `!research <question>` | Start a research run that writes a Markdown report in your workspace |
| `!status` | Show connection, preferences, task/connector counts and budget |
| `!restart` | Reset the saved session in this thread |
| `!fork <prompt>` | Branch a run from this thread's saved session |
| `!slack [connect\|disconnect]` | Connect or disconnect your Slack account for Slack MCP tools |
| `--model <name> <message>` | Use a model for one message only |

With Sign in with ChatGPT enabled for you, `/chatgpt-login` first offers **Continue with ChatGPT** or an API key; everyone else sees only the API key form. The ChatGPT form shows the sign-in link and steps: approve in the browser, then copy the full address from the page that fails to load (it starts with `http://127.0.0.1:<port>/auth/callback`) and paste it into the form. The form acknowledges immediately and confirms or explains the result in a private DM. Callback addresses pasted into ordinary Slack messages are refused like other secrets. The form also states plainly that the login is stored encrypted on this bot's server, which is run by someone else, and that OpenAI's terms currently call for a user-controlled storage and runtime.

Slash commands (ephemeral replies; login and model picker use private modals):

- `/chatgpt-login` — connect ChatGPT plan usage (when enabled for you) or save an OpenAI API key
- `/chatgpt-logout` — disconnect your ChatGPT login and/or stored API key
- `/chatgpt-reset` — reset all saved sessions for you
- `/chatgpt-model` — choose your default model

A thumbs-down reaction to the bot's reply also mutes that thread for the requester. Attaching files to a message whose text is `!knowledge add [name]` adds those files as channel reference files.

### Tools available to Codex

- Native Slack tools: `list_channels`, `read_channel`, `read_thread`, `get_user`, `add_reaction`, `send_file`, `send_message`. Access is checked against the requester, team and conversation; private channels/DMs are limited to the current conversation, guests are limited to the current conversation, and archived conversations are read-only. `send_message` always requires approval. `send_file` requires approval naming the file, size and destination whenever the target is not the current conversation and thread, and is refused for those targets in scheduled runs; `add_reaction` and same-target `send_file` are not individually approved.
- Memory: `remember`, `list_memories`, `forget` (personal notes, or channel notes that require approval to add/delete).
- Scheduling: `create_schedule`, `list_schedules`, `cancel_schedule` (`once`, `daily`, `weekly`, or `interval`; creation requires approval).
- Connectors: tools from the user's remote MCP connectors, with approval unless the user chose “Always allow”. A server's `readOnlyHint` claim is shown on the approval card as unverified and never skips approval or permits scheduled runs. Connector URLs must be public HTTPS with DNS/IP checks and pinned addresses.
- Slack account: tools from Slack's hosted MCP server when the user connects their Slack account. Known read tools are read-only; everything else is treated as a write, requires fresh approval, and is denied in scheduled runs. Outside a DM with the bot, only public search and channels verified as public can be read.
- `ask_user`: posts a private question form (not available in scheduled runs).
- Skills: built-in `documents`, `research`, `slides`, `spreadsheets`, plus `<workspace>/skills/<name>/SKILL.md`.

## Setup

### 1. Slack app

Create an app from `slack-manifest.yaml` (or its JSON equivalent) and replace every `https://example.com/...` URL with your public HTTPS URLs:

- Event/interactivity request URL: `https://<host>/slack/events`
- OAuth redirect URL: `https://<host>/slack/oauth/callback`

The manifest declares the bot scopes/events the code uses, the OAuth redirect URL, `settings.is_mcp_enabled: true`, and user scopes equal to `SLACK_ACCOUNT_SCOPES` in `src/slack/account.ts`. Install the app to your workspace and put the resulting bot token and signing secret in `.env`.

To use the Slack account connection, the app must be an internal or Marketplace app per Slack's MCP documentation, the “Slack Model Context Protocol (MCP) Server” feature must be enabled in the app settings (also represented by `is_mcp_enabled: true`), and `SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET` and `SLACK_OAUTH_REDIRECT_URL` must all be set. The redirect URL must match the app's redirect URL and the manifest.

The HTTP server exposes `POST /slack/events` (signed Slack requests, including `url_verification`) and `GET /healthz`. OAuth callbacks are accepted at `/slack/oauth/callback` and at the pathname of `SLACK_OAUTH_REDIRECT_URL`.

### 2. Docker

```sh
cp .env.example .env
# edit .env with your Slack token, signing secret and ENCRYPTION_KEYS
docker compose up -d --build
```

`docker-compose.yml` runs the bot as root with a read-only root filesystem, a writable `/tmp` tmpfs, named volumes for `/app/data`, `/app/workspaces` and `/app/agent-state`, and `CONTAINER_UID_BOUNDARY=true`. It drops all capabilities and adds only the ones the code uses: `CHOWN` (chown), `DAC_OVERRIDE` (root access inside per-user 0700 directories), `FOWNER` (chmod), `KILL` (signal Codex process groups), `SETGID`/`SETUID` (spawn helpers and `setpriv` children as per-user uids). It also sets `no-new-privileges`, `pids_limit: 512` and `mem_limit: 2g`.

### 3. Local development

```sh
bun install
cp .env.example .env
bun run dev
```

Bun loads `.env` automatically. When the bot does not run as root, privilege separation is not active: Codex runs as the current user with Codex's `workspace-write` sandbox. Keep `CONTAINER_UID_BOUNDARY=false` outside the container.

## Configuration

Every variable can also be supplied as `<NAME>_FILE`, pointing to a file whose trimmed contents are used; the `_FILE` form takes precedence and empty values count as unset.

| Variable | Default | Meaning |
| --- | --- | --- |
| `SLACK_BOT_TOKEN` | required | Slack bot token (`xoxb-...`) |
| `SLACK_SIGNING_SECRET` | required | Signing secret for `/slack/events` |
| `ENCRYPTION_KEYS` | required | Comma-separated `id:64-hex` AES-256-GCM keys; first is active, older keys decrypt existing data |
| `PORT` | `3000` | HTTP listen port for `/slack/events`, OAuth callbacks and `/healthz` |
| `DATA_DIR` | `./data` | Private bot state: encrypted credentials, settings, memories, schedules, usage, knowledge files |
| `WORKSPACES_DIR` | `./workspaces` | Per-user workspace directories |
| `AGENT_STATE_DIR` | `./agent-state` | Per-user Codex homes, sessions, preferences, uid map, snapshots, Slack account tokens |
| `ALLOWED_SLACK_USER_IDS` | empty | Comma-separated Slack user ID allowlist; empty allows all workspace users |
| `CHATGPT_LOGIN_USERS` | unset (off) | `all` or comma-separated Slack user IDs allowed to use Sign in with ChatGPT; unset disables it; invalid values fail startup |
| `DEFAULT_MODEL` | unset | Fallback model name when user/channel preferences do not set one |
| `MAX_CONCURRENT_RUNS` | `4` | Global concurrent run limit (1–1000) |
| `MAX_RUNS_PER_USER` | `1` | Concurrent runs per user (1–1000) |
| `RUN_TIMEOUT_MS` | `300000` | Per-run timeout (1–86400000) |
| `SLACK_CLIENT_ID` | unset | Slack app client ID for Slack account MCP OAuth |
| `SLACK_CLIENT_SECRET` | unset | Slack app client secret for Slack account MCP OAuth |
| `SLACK_OAUTH_REDIRECT_URL` | unset | Absolute `http(s)` redirect URL for Slack account OAuth |
| `CONTAINER_UID_BOUNDARY` | `false` | Allows Codex `danger-full-access` because the container uid is the isolation boundary; set to `true` in compose |
| `MODEL_PRICES` | empty | JSON map of `{"model":{"inputPerMillionUsd":...,"cachedInputPerMillionUsd":...,"outputPerMillionUsd":...}}` |

`SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET` and `SLACK_OAUTH_REDIRECT_URL` must be set together or all left empty (Slack account connection disabled).

### Sign in with ChatGPT (ChatGPT plan usage)

Set `CHATGPT_LOGIN_USERS=all` (every user allowed by `ALLOWED_SLACK_USER_IDS`) or `CHATGPT_LOGIN_USERS=U1,U2` to enable it for specific Slack users. Invalid values fail startup. Unset/empty disables the feature, `/chatgpt-login` shows only the API key form, and stored ChatGPT logins are not used.

Each enabled user connects their own ChatGPT account through `/chatgpt-login`. The bot exchanges the authorization code, validates the ID token and granted scopes (including `chatgpt.tokens.use.direct`), stores tokens encrypted inside the bot process, and refreshes them as needed. Tokens never enter Codex's environment, argv or `CODEX_HOME`, are never written to Slack messages or logs, and Codex keeps using the loopback relay with its per-run token. Scheduled runs use the schedule owner's login.

OpenAI's Sign in with ChatGPT Terms currently call for Authentication Tokens to be stored locally under the user's control and requests to come from the user's local runtime or a remote runtime only that user controls. This bot stores logins on its server, which is run by whoever deployed it, so using this feature here may be against those terms unless the deployment is such a user-controlled runtime. This project does not claim OpenAI approval for shared hosting. Without OpenAI's approval of shared hosting, other users should use their own OpenAI API keys; each ChatGPT account can only be connected by one Slack user in this bot.

ChatGPT plan usage token counts are shown as a **notional** cost estimate (not an API charge) using `MODEL_PRICES` when configured. Plan limits and eligibility are controlled by OpenAI in [ChatGPT Settings → Usage](https://chatgpt.com/settings/usage).

### Slack account

When `SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET` and `SLACK_OAUTH_REDIRECT_URL` are configured, the App Home tab includes a **Your Slack account** section showing whether the user is connected, what connecting allows, and a **Connect** or **Disconnect** button. `!slack`, `!slack connect` and `!slack disconnect` keep working as before.

Connecting lets ChatGPT search the user's own Slack in their DM with the bot, read only public content in channels, and require approval for every write. **Connect** creates a fresh, single-use sign-in link bound to the user who clicked and to the workspace at click time, not when Home was drawn, because links expire after 10 minutes. The link is shown in a modal opened within Slack's interaction deadline. **Disconnect** asks for confirmation before deleting and revoking the stored tokens. Both actions apply the same workspace and `ALLOWED_SLACK_USER_IDS` allowlist checks as other Slack interactions. The user's Home is refreshed after an OAuth callback completes a connection and after a disconnect. Home stays within Slack's 100-block limit whether or not this section is shown.

## Credentials and isolation

- **Encryption at rest.** `ENCRYPTION_KEYS` encrypts per-user OpenAI API keys, ChatGPT auth tokens and host ID, channel settings, connector headers, memories, schedules and Slack account tokens with AES-256-GCM. Files are written atomically with `0600` permissions under `data/` (which the image creates as `0700`).
- **OpenAI keys, ChatGPT logins and the relay.** Each Slack user's API key is validated as `sk-...` and stored only by the root bot process; OpenAI API keys and ChatGPT access tokens are displayed only masked or as an account label. For each run, Codex is configured with a loopback HTTP relay (`127.0.0.1`, ephemeral port) and a random token. The relay accepts only `POST /v1/responses` and `GET /v1/models`, swaps the token for the requester's real credential (API key or ChatGPT access token), refreshes a ChatGPT token once on 401 before any response bytes are sent, limits requests per token, and revokes the token when the run ends. The Codex child gets only a minimal platform environment plus its relay token; bot secrets, API keys and ChatGPT tokens are not in its environment, argv or `CODEX_HOME`.
- **Per-user uid isolation (root/container).** In a root process, each Slack user gets a durable unique uid/gid from `20000`–`59999` (never reused). `<WORKSPACES_DIR>/<userId>` and `<AGENT_STATE_DIR>/codex-homes/<userId>` are `0700` owned by that uid. Codex runs via `setpriv --reuid --regid --clear-groups --no-new-privs`; workspace file operations are executed by a helper process running as the same uid. With `CONTAINER_UID_BOUNDARY=true`, Codex runs with `danger-full-access` because the uid boundary, read-only root filesystem and capability set provide isolation; otherwise it uses `workspace-write`.
- **Input handling.** Slack requests are signature-verified (HMAC-SHA256, 5-minute timestamp skew, 4 MiB body limit), checked against the bot's team and the optional user allowlist, deduplicated, and treated as untrusted content when passed to the model. Messages that look like pasted secrets are refused, approval arguments containing secret-like values are rejected, and Slack-visible output is redacted with the same secret patterns (including tokens split across streamed replies and PEM private-key blocks). Slack event payloads and credentials are not written to logs.
- **Slack account OAuth.** If enabled, OAuth state is HMAC-signed with the client secret, single-use, expires after 10 minutes, and is bound to the user/team; callbacks verify the exchanged user and team. User tokens are stored encrypted, refreshed when expiring, and revoked on disconnect. MCP requests are restricted to `https://mcp.slack.com/mcp`.

## Limits

- **Runs:** `MAX_CONCURRENT_RUNS` and `MAX_RUNS_PER_USER` from config; up to 100 waiting runs; runs sharing a thread are serialized; each run is aborted after `RUN_TIMEOUT_MS` (default 5 minutes).
- **HTTP:** 4 MiB Slack request body, 5-minute signature timestamp skew, 2.5-second Slack acknowledgement deadline.
- **Attachments:** up to 10 files, 20 MiB each, 50 MiB total per message; Slack file downloads allow 5 redirects. Inline images are PNG/JPEG/GIF/WebP; PDFs and other files are saved to the workspace and referenced in the prompt. `send_file` uploads at most 25 MiB.
- **Knowledge files:** 20 files per channel, 256 KiB per file, 1 MiB total per channel, 100-character names; only verified non-guest channel members can add/list them; only the uploader or a workspace admin can remove them. Snapshots are read-only copies for a run.
- **Memory:** 2,000 characters per note; at most 20 channel notes per author per channel.
- **Schedules:** at most 10 per user; prompts up to 4,000 characters; `interval` must be at least 15 minutes (up to 365 days); daily/weekly use IANA time zones; occurrences more than 1 hour late are skipped; one-time schedules are deleted after claiming. Scheduled runs cannot create schedules, change channel notes, use `ask_user`, perform Slack account writes, send files to another conversation or thread, or call connector tools that are not always allowed.
- **Connectors/tools:** at most 20 connectors per run and 64 tools; 30-second request timeout; 32 KiB schema/tool-result limits; 1 MiB response body limit enforced while streaming (including redirect bodies, destroying the connection at the cap); connectors must be public HTTPS (private, loopback, link-local and similar addresses are blocked) with at most 5 redirects and 16 headers.
- **Slack account MCP:** at most 200 tools, 20 listing pages, 32 KiB schemas/results, 30-second connect/request timeouts.
- **Approvals/forms:** approvals expire after 5 minutes and only the requester can answer; “Always allow” applies to connectors only. `ask_user` forms allow up to 4 questions with 2–4 options each and expire after 10 minutes.
- **Slack formatting:** replies are limited to Slack's 50 blocks and 3,000 characters per section; `send_message` input is limited to 40,000 characters and split into sections.
- **Budgets:** monthly limits are per UTC month. Each run reserves $1 against personal/channel limits before starting; 75% and 90% warnings are sent once per period. Limits are off by default and can be set with `!budget` or `!configure`. Costs and budget blocking require model prices in `MODEL_PRICES`; unpriced runs are reported as unknown cost.

## Development

```sh
bun run dev        # watch mode
bun run start      # run once
bun run typecheck  # tsc --noEmit
bun test           # all tests
```

Tests for setup files can be run directly:

```sh
bun test test/manifest.test.ts test/slackAccount.test.ts
```

The code is strict TypeScript on Bun. The Docker image installs `@openai/codex` 0.180.0, Python with `python-docx`, `openpyxl` and `python-pptx` for the bundled skills, and `tini` as the entrypoint.

## Licence

Licensed under the **GNU Affero General Public License, version 3 (AGPL-3.0)**. Copyright (C) Kaihang. See `LICENSE`.
