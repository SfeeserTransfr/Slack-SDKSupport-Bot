# SDK Support Bot

A Slackbot for `#sdk2-sim-support` that watches for new questions, finds similar past threads using Claude, and replies with cited solutions.

## How it works

1. On startup, the bot pulls the last N days of channel history and builds a local cache of threads (parent + replies + permalinks).
2. When a new top-level message arrives, it sends the message + the cached history to Claude (`claude-sonnet-4-5`) and asks it to identify similar past threads with a confidence score.
3. If any matches clear the confidence threshold, the bot replies in a thread with: (a) links to the matching threads, (b) a short suggested solution synthesized from those threads' resolutions, and (c) a "I'm a bot, verify this" disclaimer.

The bot uses Anthropic's prompt caching so the (large, stable) channel history is only fully processed every ~5 minutes, keeping API costs low.

## Setup

### 1. Install dependencies

```bash
cd sdk-support-bot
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

### 5. Get an Anthropic API key

Go to <https://console.anthropic.com> → **API Keys** → create one. Paste into `ANTHROPIC_API_KEY`.

### 6. Run it

```bash
npm start
```

First boot will take a few minutes while it indexes channel history. Subsequent boots reuse the cache on disk.

## Tuning

All knobs live in `.env`:

| Variable | What it does |
|---|---|
| `HISTORY_DAYS` | How far back to index. Larger = better matches, slower first boot, more Claude tokens per call. 90 is a good default. |
| `CONFIDENCE_THRESHOLD` | Minimum match score (0-1) before the bot posts. Start at `0.55`; raise if it's too noisy, lower if it's missing obvious matches. |

The bot also skips messages shorter than 20 characters to avoid responding to "anyone there?" type pings — adjust in `src/index.js` if needed.

## Deployment options

Since you weren't sure where to host, here's a quick comparison:

- **Local machine / always-on dev box** — simplest. Just `npm start` in a `tmux` session or as a `systemd` service. Use Socket Mode so you don't need a public URL.
- **Fly.io / Railway / Render** — easy cloud deploys for Node.js, free tiers exist. Use Socket Mode here too.
- **AWS Lambda / Cloud Run** — works but you lose the in-memory cache on every cold start, so you'd need to move the cache to S3/Redis. Only worth it if you need scale.

For most teams, a small always-on VM or a $5 Render service is the right answer.

## Maintenance

Refresh the thread cache nightly so new resolved threads become matchable:

```bash
# crontab -e
0 4 * * *  cd /path/to/sdk-support-bot && /usr/bin/npm run build-cache
```

The bot also auto-rebuilds on startup if the cache is older than 24 hours.

## Cost estimate

With `claude-sonnet-4-5` at $3/M input, $15/M output, and prompt caching reducing repeat-input cost by ~90%:

- A 90-day channel with ~500 threads ≈ 60K input tokens per call (~$0.18 uncached, ~$0.02 cached).
- ~10 questions/day → roughly $0.50–$2/day depending on cache hit rate.

## Files

- `src/index.js` — Slack event handler, main loop
- `src/thread-cache.js` — pulls channel history, groups into threads, persists to `.thread-cache.json`
- `src/matcher.js` — sends question + history to Claude, parses structured response
- `src/build-cache.js` — standalone cache rebuilder for cron
