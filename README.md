# SDK Support Bot

A Slackbot for `#sdk2-sim-support` that watches for new questions, finds similar past threads using Claude, and replies with cited solutions.

## How it works

1. On startup, the bot pulls the last `HISTORY_DAYS` days of channel history and builds a local cache of threads (parent + replies + permalinks). Default is 360 days.
2. When a new top-level message arrives, the bot first runs a **BM25 lexical pre-filter** locally to pick the top-N most relevant past threads (default 50). Only those are sent to Claude (`claude-sonnet-4-5`), which judges similarity with a confidence score. This keeps Claude payload size flat regardless of cache size — a 500-thread cache costs the same per call as a 50-thread cache.
3. If any matches clear the confidence threshold, the bot replies in a thread with: (a) links to the matching threads, (b) a short suggested solution synthesized from those threads' resolutions, and (c) a "I'm a bot, verify this" disclaimer.

The bot also runs an **incremental cache refresh every `REBUILD_INTERVAL_DAYS` days** (default 7) while it's running. Incremental refresh only pulls the recent window from Slack, merges new threads / refreshed replies into the cache, and trims out anything that's now older than `HISTORY_DAYS`. No Claude tokens are spent — only Slack API calls.

## Setup

### 1. Install dependencies

```bash
npm install
cp .env.example .env
```

### 2. Create the Slack app

Go to <https://api.slack.com/apps> → **Create New App** → **From scratch**. Name it (e.g. "SDK Support Bot") and pick your workspace.

**OAuth & Permissions** → add these Bot Token Scopes:

- `channels:history` — read public channel messages
- `channels:read` — find channel info
- `chat:write` — post replies
- `groups:history` and `groups:read` — only if `#sdk2-sim-support` is a private channel

**Event Subscriptions** → toggle on. Choose one:

- **Socket Mode** (easiest, no public URL): go to **Socket Mode** → enable it → generate an **App-Level Token** with the `connections:write` scope. Copy this as `SLACK_APP_TOKEN`.
- **HTTP Mode** (production): set the Request URL to `https://your-domain.com/slack/events` and skip the App-Level Token. Set `USE_SOCKET_MODE=false` in `.env`.

Subscribe to bot events:

- `message.channels` (or `message.groups` if private)

**Install App** → install to workspace, copy the **Bot User OAuth Token** (`xoxb-...`) as `SLACK_BOT_TOKEN`. Grab the **Signing Secret** from **Basic Information** as `SLACK_SIGNING_SECRET`.

### 3. Invite the bot to the channel

In Slack, go to `#sdk2-sim-support` and run `/invite @SDK Support Bot`. The bot can't read history without being a member.

### 4. Get the channel ID

In Slack: right-click the channel → **View channel details** → scroll to bottom. Copy the ID (starts with `C`) into `SUPPORT_CHANNEL_ID`.

### 5. Make sure Claude Code is installed and logged in

This bot uses the **Claude Agent SDK**, which under the hood spawns Claude Code as a subprocess. That means it inherits whatever auth your local `claude` command uses — including your **Claude Pro or Max subscription**. No API key, no AWS account, no separate billing.

Verify Claude Code is set up:

```bash
claude --version
claude /status
```

If `/status` shows you're logged in with your Anthropic account, you're done. If not, run `claude` and follow the login prompts (choose "Claude account with subscription").

> **About this setup**: This is fine for **personal/local testing** of a tool you're building. Anthropic's terms don't allow re-distributing apps that authenticate via someone else's claude.ai subscription, so when you're ready to put this in front of your team (i.e. real users hitting it), you'll want to switch the matcher back to a proper API auth path (Anthropic API or Bedrock). The Slack/cache code stays the same — only `src/matcher.js` needs to change.

### 6. Run it

```bash
npm start
```

First boot will take a few minutes while it indexes channel history. Subsequent boots reuse the cache on disk.

## Tuning

All knobs live in `.env`:

| Variable | What it does |
|---|---|
| `HISTORY_DAYS` | How far back to index. With the BM25 pre-filter, larger windows don't increase per-call Claude tokens — only first-boot Slack reindex time. 360 is a sensible default; raise to 540+ for slow-moving channels. |
| `CONFIDENCE_THRESHOLD` | Minimum match score (0-1) before the bot posts. Start at `0.55`; raise if it's too noisy, lower if it's missing obvious matches. |
| `MAX_MATCHER_CANDIDATES` | Top-N threads (by BM25 score) sent to Claude per question. 50 is plenty for ~500-thread caches. Drop to 25 if you want even cheaper calls; raise to 100 for very dense / similar topics. |
| `REBUILD_INTERVAL_DAYS` | How often the bot does an incremental cache refresh while running. Default 7 (weekly). Also used as the staleness threshold on boot — restart within this window and the bot just loads the disk cache. |

The bot also skips messages shorter than 20 characters to avoid responding to "anyone there?" type pings — adjust in `index.js` if needed.

If you change `HISTORY_DAYS` to a **larger** value, the next boot will detect the coverage gap and run a full rebuild automatically (no need to delete the cache file).

## Deployment options

Since you weren't sure where to host, here's a quick comparison:

- **Local machine / always-on dev box** — simplest. Just `npm start` in a `tmux` session or as a `systemd` service. Use Socket Mode so you don't need a public URL.
- **Fly.io / Railway / Render** — easy cloud deploys for Node.js, free tiers exist. Use Socket Mode here too.
- **AWS Lambda / Cloud Run** — works but you lose the in-memory cache on every cold start, so you'd need to move the cache to S3/Redis. Only worth it if you need scale.

For most teams, a small always-on VM or a $5 Render service is the right answer.

## Maintenance

The running bot refreshes its own cache automatically every `REBUILD_INTERVAL_DAYS` (default 7) — incremental, no Claude tokens, just a few dozen Slack API calls. You normally don't need a cron job.

If the bot isn't running 24/7 and you want a periodic standalone rebuild anyway:

```bash
# crontab -e
0 4 * * 0  cd /path/to/sdk-support-bot && /usr/bin/npm run build-cache
```

Boot behavior:
- Empty cache or `HISTORY_DAYS` increased → full rebuild (~4 min for 360 days).
- Cache older than `REBUILD_INTERVAL_DAYS` → incremental refresh (~30s).
- Otherwise → skip rebuild, load from disk and start serving immediately.

## Cost / quota notes

This bot uses your Claude Pro/Max subscription quota via Claude Code. Each new question triggers one model call sized to `MAX_MATCHER_CANDIDATES` threads (~15K input tokens at the default 50). With BM25 pre-filtering, this stays roughly constant whether your cache holds 100 or 1,000 threads.

If you ever hit subscription limits or want to deploy this for your team, switch `matcher.js` to authenticate via the Anthropic API or AWS Bedrock — pricing then becomes $3/M input + $15/M output, ≈ $0.10–$0.50/day for typical traffic.

## Files

- `index.js` — Slack event handler, main loop, weekly refresh scheduler
- `thread-cache.js` — pulls channel history, groups into threads, persists to `.thread-cache.json`, runs the BM25 lexical pre-filter
- `matcher.js` — sends top-N candidates to Claude, parses structured response
- `build-cache.js` — standalone cache rebuilder for cron
