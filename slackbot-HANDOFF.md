# Slack SDK Support Bot — Handoff

A Node.js Slackbot that (a) auto-suggests similar past threads on new support
questions and (b) posts a weekly summary of shipped work. This document walks
someone starting from scratch through why it exists, what it does, how to
stand up a copy, and every non-obvious pitfall we hit along the way.

**Repo pattern:** ES modules, plain JS (no TypeScript build step), source at
the repo root, on-disk JSON for state (no DB), single process runs
everything. Optimized for fast edit/run iteration on one Windows laptop.

---

## Table of contents

1. [Purpose](#purpose)
2. [Origin story — how the scope grew](#origin-story--how-the-scope-grew)
3. [User stories](#user-stories)
4. [Architecture at a glance](#architecture-at-a-glance)
5. [Dependencies](#dependencies)
6. [Setup instructions](#setup-instructions)
7. [Operations — running, stopping, monitoring](#operations--running-stopping-monitoring)
8. [Common pitfalls we hit](#common-pitfalls-we-hit)
9. [Ways to improve](#ways-to-improve)
10. [Notes for the next Claude agent](#notes-for-the-next-claude-agent)

---

## Purpose

Slack #sdk2-sim-support is Transfr's internal-plus-external-partner channel
for SDK questions. Volume is moderate (a few top-level questions a day, dozens
of thread replies). Two problems the bot solves:

1. **Rediscovery is slow.** The same "why is X failing to load in the build?"
   question gets asked every few weeks — often by a different customer — and
   the answer already exists in a thread from months ago. A human answers
   again from memory, or fumbles through search.

2. **What shipped this week?** SDK customers and internal partner teams want
   to know what changed in the four SDK packages every Friday, grouped by
   theme, in language non-engineers can read. Compiling that manually every
   week takes 30-60 minutes and is easily skipped.

The bot does both.

- **Service 1 — Similar-thread matcher.** Watches `#sdk2-sim-support` (and
  a second help-desk-mirror channel). On each new top-level question: runs
  a local BM25 lexical prefilter over the last 360 days of channel history,
  ships ~50 top candidates to Claude, and if Claude returns matches with
  ≥0.55 confidence, posts a threaded reply citing the past threads plus a
  short suggested solution.

- **Service 2 — Weekly changelog.** Every Friday at 5pm ET, pulls merged PRs
  to `develop` across the four SDK repos and resolved Jira tickets tagged
  with SDK components, hands the bundle to Claude to draft user-facing
  summaries grouped by theme, and posts to Slack.

Both services run in one Node process out of the same repo.

---

## Origin story — how the scope grew

The project's shape today is the result of ~6 months of small additions.
Each was well-scoped when it landed:

1. **v1 — Similarity matcher only.** Watch one channel, BM25 → Claude →
   threaded reply. Cache lives in `.thread-cache.json`. That's it.
2. **Extended to 360-day history.** With the BM25 prefilter, more history
   is essentially free for Claude token cost, but the first cache build is
   long (Slack Tier 3 rate limits at ~50/min).
3. **Weekly changelog added** as a second service in the same process.
   Independent of the matcher; disabled at boot if Jira creds aren't set.
4. **Confluence mirror (prototype)** — every Friday's changelog gets
   mirrored to a Confluence page that the bot owns. Deliberately simple:
   the local `.confluence-history.json` is the source of truth, and the
   bot re-renders the whole page from it each week.
5. **Helpdesk-mirror channel added.** Second Slack channel that mirrors
   incoming ProProfs help-desk tickets. Same cache and matcher, different
   filter logic (ticket dedup, customer-vs-support classification via
   signature detection). Enabled the cross-pollination we wanted: a
   customer question in the help-desk mirror can match a resolution from
   the live SDK channel and vice versa.
6. **Reliability hardening after zombie-connection incidents.**
   - Graceful shutdown via `.bot-stop` file poll + SIGINT/SIGTERM/SIGBREAK
     handlers.
   - `uncaughtException` / `unhandledRejection` handlers that log a stack
     trace before dying.
   - `.bot-heartbeat` file bumped every 30s so a watchdog can distinguish
     "PID alive but frozen" from "actually pumping the event loop."
   - Windows Task Scheduler watchdog (`watchdog.ps1`) that restarts a
     stale bot every 5 minutes.
7. **Auto-cleanup of orphaned bot replies.** When a user deletes their
   original question, the bot's threaded reply gets auto-deleted so it
   doesn't sit under a tombstoned parent.
8. **Auto-catchup for missed changelogs.** If the bot was down at Fri
   17:00 ET, the next successful Friday post extends its window back to
   the last successful fire date so nothing gets skipped silently.

The lesson worth carrying to a new project: **each addition kept the code
paths lean and the boundaries clean.** The cache is agnostic to what
matcher uses it. The matcher is agnostic to which channel a question comes
from. The scheduler is agnostic to what it fires. Adding a second channel
required no cache-code changes beyond stamping a `channelId` per thread.

---

## User stories

- As a **support engineer** in `#sdk2-sim-support`, I want new questions
  to auto-suggest similar past threads so I don't re-explain the same fix
  three times a month.
- As an **SDK customer** asking a question, I want a fast pointer to a
  past resolution before waiting for a human — even if it's just a link.
- As the **support team** monitoring the help-desk-mirror channel, I want
  the bot to surface prior context for incoming tickets so I can respond
  with confidence and cite past resolutions.
- As an **SDK stakeholder** (PM, partner team, customer), I want a Friday
  digest of what shipped this week, grouped by theme, in plain language
  I can share upstream.
- As the **bot operator**, I want the bot to self-heal so I can go on
  vacation without support quality dropping.
- As a **future maintainer**, I want each code path to have breadcrumbs
  (log tags, uncaught-error stacks, a heartbeat) so debugging a failure
  doesn't require reproducing it.

---

## Architecture at a glance

```
                     ┌───────────────────────────────────────┐
                     │              index.js                 │
                     │  (Bolt app + boot + wiring)           │
                     └───────────────┬───────────────────────┘
                                     │
     ┌───────────────────────────────┼───────────────────────────────┐
     │                               │                               │
┌────▼─────────────┐   ┌─────────────▼──────────┐   ┌────────────────▼────────────┐
│ Similarity       │   │ Weekly changelog       │   │ Auto-cleanup + heartbeat   │
│ matcher          │   │ (scheduler + runner)   │   │ + graceful shutdown        │
│                  │   │                        │   │                             │
│ - BM25 prefilter │   │ - GitHub PRs (gh CLI)  │   │ - .bot-heartbeat every 30s │
│   over cache     │   │ - Jira REST            │   │ - SIGINT/SIGTERM/SIGBREAK  │
│ - Claude Agent   │   │ - Claude Agent SDK     │   │ - .bot-stop file poll      │
│   SDK (schema)   │   │ - Slack post + optional│   │ - uncaught*/unhandledRej    │
│ - Threaded reply │   │   Confluence mirror    │   │ - .bot-replies.json map    │
└──────────────────┘   └────────────────────────┘   └────────────────────────────┘
     │                               │                               ▲
     ▼                               ▼                               │
┌──────────────────┐   ┌────────────────────────┐                   │
│ thread-cache.js  │   │ .changelog-last-fire   │                   │
│ (BM25 index +    │   │ .user-map.json         │                   │
│  channel-tagged  │   │ .confluence-history    │                   │
│  threads on disk)│   │ .confluence-page.json  │                   │
└──────────────────┘   └────────────────────────┘                   │
                                                                    │
                                                    ┌───────────────┴─────────────┐
                                                    │ Watchdog (Task Scheduler)  │
                                                    │ every 5 min:               │
                                                    │  heartbeat stale? restart. │
                                                    └────────────────────────────┘
```

### File map

| File | Role |
|---|---|
| `index.js` | Boot, Slack event router (per channel), both schedulers wired up, graceful shutdown, heartbeat. |
| `thread-cache.js` | Slack history fetcher, on-disk cache, BM25 search, incremental refresh. Multi-channel: each thread stamped with source `channelId`. |
| `matcher.js` | Service 1 — Claude call via Agent SDK, structured output, parses matches. |
| `helpdesk-handler.js` | Parser for ProProfs helpdesk forwards. Classifies customer vs support-agent reply via signature position. |
| `helpdesk-state.js` | On-disk set of ticket IDs we've already replied to. Seeds from channel history on first boot to avoid ambushing in-flight tickets. |
| `bot-replies.js` | On-disk map of `(channel, parentTs) → botReplyTs` for auto-cleanup when parents are deleted. |
| `weekly-changelog.js` | Service 2 — fetches PRs/Jira, resolves users, renders, posts. Also exports `scheduleWeeklyChangelog()`. |
| `changelog-summarizer.js` | Service 2 — Claude wrapper that turns raw bundle into grouped summaries. |
| `confluence-publisher.js` | Prototype Confluence mirror. Activated by setting `CONFLUENCE_SPACE_KEY`. |
| `run-changelog.js` | Standalone runner (`npm run changelog`, supports `--dry-run`, `--since=YYYY-MM-DD`). |
| `build-cache.js` | Standalone cache rebuilder for cron / manual runs. Supports `--incremental`. |
| `start-bot.ps1` | Foreground launcher (Ctrl+C stops gracefully via SIGINT handler). |
| `stop-bot.ps1` | Force-kill helper. Prefer `.bot-stop` for graceful shutdown; this is the fallback. |
| `restart-bot.ps1` | Graceful stop then detached relaunch via `Start-Process`. What the watchdog invokes. |
| `watchdog.ps1` | Reads `.bot-heartbeat`, calls `restart-bot.ps1` if stale (>3 min) or process missing. Runs from Task Scheduler every 5 min. |
| `inspect-helpdesk-channel.js` | One-shot debug helper — dumps recent helpdesk-channel message structure. Keep for future filter debugging. |
| `.env` | Secrets and tunables. Never commit. |
| `.thread-cache.json` | Persisted thread cache. Safe to delete — will be rebuilt on boot. |
| `.user-map.json` | Cached GitHub login → Slack ID and Jira accountId → Slack ID. Safe to delete (slower rebuild). |
| `.changelog-last-fire.json` | Idempotency guard for weekly changelog. Also drives auto-catchup window. |
| `.helpdesk-tickets-seen.json` | Set of ticket IDs the bot has already responded to. |
| `.bot-replies.json` | Persisted map for auto-delete-orphan-reply feature. |
| `.bot-heartbeat` | Bumped every 30s while alive. Watchdog reads mtime. |
| `.bot-stop` | Touch this to trigger graceful shutdown. Auto-cleared on boot. |
| `.confluence-history.json` | (Prototype) Local source-of-truth for the Confluence page contents. |
| `.confluence-page.json` | (Prototype) Cached Confluence page id so we don't re-search by title. |
| `bot.log` | Merged stdout+stderr from the running bot. |
| `watchdog.log` | UTC-timestamped log of watchdog actions (only writes when it acts). |

---

## Dependencies

### Runtime

- **Node.js ≥ 18.** ES modules (`"type": "module"` in package.json). No
  TypeScript build step.
- **`@slack/bolt`** — Socket Mode receiver (no public URL needed).
- **`@anthropic-ai/claude-agent-sdk`** — calls Claude with structured
  output (JSON schema). See [pitfall #1](#pitfalls) about the outputFormat
  shape.
- **`dotenv`** — env loading.

That's it. Three top-level dependencies. Deliberately small.

### External services / tools

- **Slack app** with Socket Mode enabled. Scopes: `channels:history`,
  `channels:read`, `chat:write`. Optional but recommended: `users:read`
  (for real @mentions in the changelog rendering; without it the bot
  falls back to a safe zero-width-space "@Name" that looks like a mention
  but doesn't ping — see [pitfall #8](#pitfalls)).
- **Anthropic account** — the bot uses the local Claude CLI's login by
  default (Pro/Max/Team subscription). **For any team-facing deployment,
  switch to `ANTHROPIC_API_KEY` or AWS Bedrock** — Anthropic's terms don't
  permit distributing apps that authenticate via someone else's
  subscription.
- **`gh` CLI** — locally-authenticated, used for GitHub PR data in the
  changelog. Must be on the bot process's PATH at runtime.
- **Jira API token** — for the changelog. Basic-auth via
  `JIRA_EMAIL` + `JIRA_API_TOKEN`.
- **(Optional) Confluence space** for the prototype mirror.

### Platform-specific (Windows)

- **Git-bash installed and its path in `CLAUDE_CODE_GIT_BASH_PATH`.** The
  SDK-bundled `claude.exe` requires this — see [pitfall #17](#pitfalls).
- **Windows Task Scheduler** for the watchdog. On macOS/Linux, swap for
  `launchd` / `systemd` / a cron entry running `watchdog.ps1`-equivalent.

---

## Setup instructions

### 1. Clone and install

```bash
git clone <your-fork-url>
cd Slack-SDKSupport-Bot
npm install
```

### 2. Create the Slack app

At https://api.slack.com/apps → **Create New App** → **From scratch**.

- **Socket Mode:** Enable. Generate an App-Level Token with
  `connections:write` scope — this is the `xapp-...` token.
- **OAuth & Permissions →** Bot scopes: `channels:history`,
  `channels:read`, `chat:write`. Optional: `users:read`.
  Install the app to your workspace → this yields the `xoxb-...` bot
  token.
- **Event Subscriptions:** enabled with Socket Mode. Subscribe to bot
  events: `message.channels`.
- **Basic Information:** copy the Signing Secret (only needed if you
  ever switch to HTTP mode; unused with Socket Mode).
- Invite the bot to whatever channels it should watch:
  `/invite @your-bot-name` in each channel.

Note the two channel IDs (right-click channel → View channel details →
bottom of dialog). The bot supports one primary "general" channel and
one optional "helpdesk-mirror" channel. Point them at the same channel
during initial testing if you don't have both.

### 3. Configure `.env`

Copy `.env.example` if present, otherwise create `.env` at the repo root:

```bash
# Slack
SLACK_BOT_TOKEN=xoxb-...
SLACK_APP_TOKEN=xapp-...
SLACK_SIGNING_SECRET=...
SUPPORT_CHANNEL_ID=C...            # required
HELPDESK_CHANNEL_ID=C...           # optional; second channel with different filter logic

# Matcher tuning
HISTORY_DAYS=360                   # rolling history window
CONFIDENCE_THRESHOLD=0.55          # min confidence before bot replies
MAX_MATCHER_CANDIDATES=50          # BM25 top-N shipped to Claude per question
REBUILD_INTERVAL_DAYS=7            # incremental refresh cadence

# Runtime
USE_SOCKET_MODE=true

# Windows only — where your git-bash lives
CLAUDE_CODE_GIT_BASH_PATH=C:\Users\<you>\AppData\Local\Programs\Git\bin\bash.exe

# Weekly changelog (all optional — Service 2 stays dormant if JIRA_API_TOKEN unset)
JIRA_EMAIL=you@example.com
JIRA_API_TOKEN=...                 # Atlassian id → Manage Account → Security → API tokens
JIRA_BASE_URL=https://<your-workspace>.atlassian.net
GITHUB_ORG=<your-org>
CHANGELOG_REPOS=repo1,repo2,repo3  # comma-separated; defaults are hardcoded
CHANGELOG_CHANNEL_ID=C...          # defaults to SUPPORT_CHANNEL_ID
CHANGELOG_FIRE_DAY=Fri
CHANGELOG_FIRE_HOUR=17
CHANGELOG_TIMEZONE=America/New_York
CHANGELOG_DAYS_BACK=7              # fallback window; auto-catchup uses last-fire date instead

# Confluence mirror prototype — unset to disable
CONFLUENCE_SPACE_KEY=              # e.g. SDK
CONFLUENCE_PAGE_TITLE=SDK Weekly Changelog
CONFLUENCE_PARENT_PAGE_ID=         # optional parent under which to create the page
```

### 4. First-boot cache build

The bot rebuilds `.thread-cache.json` from Slack history on first boot.
**With `HISTORY_DAYS=360` and one moderately busy channel, expect
10-30 minutes.** Threads with replies each need a `conversations.replies`
call rate-limited at Tier 3 (~50/min).

**If you want to smoke-test before committing to a 30-min build**, set
`HISTORY_DAYS=30` for the first run, then bump it up later. The bot's
boot logic detects when `HISTORY_DAYS` grows and does a full rebuild.

### 5. Launch

```powershell
./start-bot.ps1                    # foreground, Ctrl+C stops gracefully
```

The bot logs to stdout. Redirect to a file if you want persistent logs:

```powershell
node index.js *>> bot.log          # PowerShell 5.1 syntax to merge streams
```

Watch for `⚡ Bot running in Socket Mode` — that's the ready signal.

### 6. Set up the watchdog (highly recommended)

The bot will die occasionally for opaque reasons — OS session cleanup,
memory pressure, sleep/wake edge cases. Without a watchdog you'll miss
questions for hours. Setup:

```powershell
$scriptPath = Join-Path (Get-Location) 'watchdog.ps1'
$action = New-ScheduledTaskAction -Execute 'powershell.exe' `
    -Argument "-NoProfile -WindowStyle Hidden -File `"$scriptPath`""
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddSeconds(30) `
    -RepetitionInterval (New-TimeSpan -Minutes 5)
$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Minutes 4) `
    -MultipleInstances IgnoreNew
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive
Register-ScheduledTask -TaskName 'SDKSupportBotWatchdog' `
    -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force
```

Verify:

```powershell
Get-ScheduledTask -TaskName 'SDKSupportBotWatchdog' | Format-List
```

To disable:

```powershell
Unregister-ScheduledTask -TaskName 'SDKSupportBotWatchdog' -Confirm:$false
```

On macOS/Linux, the equivalent is a cron entry running
`bash watchdog.sh` (you'd need to port the .ps1 logic — ~20 lines).

---

## Operations — running, stopping, monitoring

### Launch

- **Foreground** (interactive terminal): `./start-bot.ps1`. Ctrl+C
  triggers graceful shutdown.
- **Detached** (survives terminal close):

  ```powershell
  Start-Process -FilePath cmd.exe `
      -ArgumentList '/c node index.js >> bot.log 2>&1' `
      -WindowStyle Hidden -PassThru
  ```

### Stop

- **Graceful:** `echo "" > .bot-stop`. Bot detects within ~2 seconds,
  closes the WebSocket cleanly, exits.
- **Force (fallback):** `./stop-bot.ps1` or `Stop-Process -Force`. Only
  use this if graceful shutdown didn't complete. Force-kills leave a
  WebSocket half-open that Slack takes minutes to GC — see [pitfall
  #18](#pitfalls) about zombie connections.

### Monitor

- **Logs:** `Get-Content bot.log -Wait` (or `tail -f bot.log` in git-bash).
- **Structured tags** for grep-ability:
  - `[boot]` startup / shutdown / scheduling
  - `[cache]` cache build / load / search / save
  - `[event]` raw inbound Slack message events
  - `[new]` events that passed all filters and will be processed
  - `[skip]` events filtered out (with reason)
  - `[matcher]` Service 1 Claude calls and their results
  - `[result]` match outcomes
  - `[helpdesk-*]` helpdesk-channel-specific processing
  - `[changelog]` Service 2 pipeline progress
  - `[changelog-summarizer]` Service 2 Claude calls
  - `[user-map]` Service 2 GitHub/Jira → Slack identity resolution
  - `[confluence]` Prototype Confluence mirror progress
  - `[cleanup]` Auto-delete of orphaned bot replies
  - `[shutdown]` Graceful shutdown steps
  - `[error]` recoverable handler failures
  - `[fatal]` unrecoverable / uncaught errors
- **Heartbeat:** `.bot-heartbeat` file mtime should be within the last
  60 seconds. Watchdog checks this every 5 min.
- **Watchdog activity:** `watchdog.log` records only restart actions
  (no noise for healthy ticks).

### Common ops tasks

- **Manual weekly changelog** (catch-up post):
  ```powershell
  npm run changelog                       # posts using auto-catchup window
  npm run changelog -- --dry-run          # renders to stdout, doesn't post
  npm run changelog -- --since=2026-06-05 # explicit window start
  ```
- **Cache rebuild from scratch:** `rm .thread-cache.json` then restart
  the bot. Full rebuild kicks in.
- **Cache incremental refresh:** happens automatically every
  `REBUILD_INTERVAL_DAYS`; manually via `node build-cache.js --incremental`.
- **Force-clear helpdesk seen-tickets** (rare, e.g. testing):
  `rm .helpdesk-tickets-seen.json` then restart. The bot re-seeds from
  recent channel history to avoid ambushing in-flight tickets.

---

## Common pitfalls we hit

<a id="pitfalls"></a>

Numbered so `#pitfalls-N` links work.

1. **Claude Agent SDK `outputFormat` shape.** The SDK accepts
   `{ type: 'json_schema', schema }`, NOT the OpenAI-style nested
   `{ type, json_schema: { name, strict, schema } }`. The wrong shape is
   silently ignored and `message.structured_output` comes back `undefined`.
2. **`systemPrompt` + `allowedTools: []` are both required.** Omit the
   `systemPrompt` and the SDK uses its default coding-agent prompt; the
   model tries to call Read/Glob/etc. that are blocked → `error_max_turns`.
3. **Windows process killing.** `Stop-Process` on the `npm` wrapper does
   NOT kill the child `node.exe`. Kill the actual node PID:
   ```powershell
   Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
     Where-Object { $_.CommandLine -match 'index\.js' } |
     ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
   ```
4. **Slack rate limits during bulk builds.** Tier 3 endpoints
   (`conversations.history`, `conversations.replies`) cap at ~50/min. The
   builder sleeps 1.2s **only when an API call was actually made** (a
   parent with 0 replies skips both the replies call AND the sleep). We
   optimized this after the helpdesk channel added ~1200 zero-reply parent
   messages that were otherwise costing 25 minutes of no-op sleeps.
5. **Permalinks are fetched lazily**, not during bulk build — halves
   the API load. `cache.getPermalink(index)` resolves on demand at
   reply-time and caches back into the in-memory thread.
6. **BM25 prefilter preserves original indices.** `toContextDocument({
   indices })` renders only the chosen threads but tags each block with
   its ORIGINAL index, so `[N]` references in Claude's response still
   resolve via `cache.getByIndex(N)`.
7. **`HISTORY_DAYS` shrink does not auto-trim.** `coverageGrew` only
   fires when the value increases. If you shrink it, delete
   `.thread-cache.json` to force a rebuild.
8. **The `@​Name` mention format is intentional.** Uses U+200B (zero-width
   space) so it renders as `@Name` but does NOT ping. We chose this over
   real `<@USERID>` mentions to avoid notifying 5-7 people every Friday
   for a low-urgency post.
9. **Claude does NOT do attribution.** The summarizer returns groups +
   summaries + which PR/ticket IDs each item references. The renderer
   mechanically derives builders/reviewers from the original PR + ticket
   data. Keep this separation — when Claude was given names in the
   bundle, it occasionally swapped them or invented reviewer credits.
10. **Jira `componentMatch()` JQL function** wasn't enabled on our
    Atlassian instance. We list each SDK component explicitly in
    `fetchSdkTicketsResolvedSince`.
11. **PR review states matter for credits.** Renderer counts reviewers
    whose latest review is `APPROVED` / `CHANGES_REQUESTED` / `DISMISSED`;
    skips `COMMENTED` / `PENDING` and self-reviews. Adjust per your team's
    conventions.
12. **Scheduler uses minute-poll, not `setTimeout` to a target time.**
    More robust to DST, clock drift, and process restarts than computing
    ms-until-next-Friday. Two dedup guards prevent double-fires: an
    in-process `inFlight` boolean AND `.changelog-last-fire.json` written
    BEFORE `run()` (not after).
13. **`gh` must be on the bot's PATH at runtime.** On Windows the installer
    puts it at `C:\Program Files\GitHub CLI` — make sure a fresh PowerShell
    session sees it before launching the bot.
14. **(Prototype) The Confluence page is OWNED by the bot.** Every Friday
    the page body is re-rendered from `.confluence-history.json` and PUT.
    Manual edits between Fridays will be overwritten. Deliberate for
    prototype simplicity; if promoted, use HTML-comment markers to delimit
    a bot-managed region or split into child pages.
15. **(Prototype) Confluence failures are non-fatal.** The Slack post is
    the user-facing artifact and we don't roll it back if Confluence
    fails. Logged with `[error]`, run completes successfully.
16. **Develop release versions come from `transfrbot`.** `extractDevelopVersion`
    scans PR comments for the semantic-release notice `"included in
    version X.Y.Z-develop.NN"` and surfaces only the develop pre-release
    (stable releases are intentionally hidden). Match is by content
    pattern, not author name.
17. **Windows requires git-bash for the SDK-bundled Claude binary.** The
    bundled `claude.exe` (under `node_modules/@anthropic-ai/claude-agent-sdk-win32-x64/`)
    exits code 1 with a git-bash hint if it can't find bash. Fix: set
    `CLAUDE_CODE_GIT_BASH_PATH` in `.env` pointing to `bash.exe`. The
    SDK's stderr is piped to `'ignore'` so this error is invisible unless
    you instrument it — we did.
18. **Zombie Slack connections from hard-kills.** Every `Stop-Process
    -Force` (or crash) drops the WebSocket without a close-frame. Slack
    takes minutes-to-hours to GC the dead slot. Over weeks of hard-kills
    we accumulated up to 10 zombies; Slack round-robins events across
    ALL connections, so most inbound messages went to dead sockets. Fix
    is a combination: graceful shutdown handlers + watchdog + never
    force-kill unless graceful failed.
19. **Message deletions come as `subtype=message_changed` with inner
    `message.subtype=tombstone`**, not the older `subtype=message_deleted`.
    The auto-cleanup handler checks both to be safe.
20. **ProProfs help-desk forwards look identical to customer messages AND
    support replies** at the Slack API level (same user, bot_id, app_id).
    The bot classifies by CONTENT: support reply signature ("SDK VR
    Support" or configured alternates) appearing BEFORE the first email-
    quoted history divider (`\nOn <Day>,`). Signature-inside-quoted-history
    isn't a support reply — that's a customer quoting a prior message.
    Getting this wrong classifies every customer message as support
    (silent skip) — see the "first attempt was wrong" commit history for
    what that looks like.
21. **Auto-catchup for missed changelogs** — if the bot was down at Fri
    17:00 ET, the next successful fire extends its window back to the
    last successful fire date. No manual catch-up required unless the
    outage is long enough that you want a mid-week post; in that case
    use `npm run changelog -- --since=YYYY-MM-DD`.

---

## Ways to improve

Roughly ordered by ROI, easiest wins first.

- **Instrument `[result] no confident matches`** with the top-3 Claude-
  returned candidates + their below-threshold confidences. Right now silent
  rejections are opaque — you don't know if the top candidate was 0.51
  (just barely) or 0.20 (genuinely nothing).
- **Add `users:read` scope** so the changelog can render real `<@U...>`
  mentions when appropriate (or at least the correct name). Current
  zero-width-space workaround is fine but a real Slack profile link is
  richer.
- **Feedback loop from 👎 reactions.** Bot currently invites a thumbs-down
  in every reply but doesn't subscribe to `reaction_added`. Track per-thread
  feedback in a small `.feedback.json`; at ≥N thumbs-down auto-edit the
  reply with a "withdrawn — see thread for the right answer" footer;
  surface a weekly accuracy report.
- **Handle screenshot-only posts** (top-level message with a file
  attachment and no text caption). Currently filtered by the min-length
  check, which is right for now but excludes real questions where the
  screenshot IS the question. Options: OCR the attachment, or fall back
  to matching on the thread title / author's recent context.
- **Cross-workspace / multi-tenancy.** If a second team wants a copy,
  the on-disk state (`.thread-cache.json`, `.user-map.json`, etc.) all
  needs to be workspace-scoped. Straightforward but not zero cost.
- **Move off local Claude CLI auth to `ANTHROPIC_API_KEY` or AWS Bedrock.**
  **Required before any team-facing deployment** — Anthropic's terms
  don't allow distributing apps that authenticate via someone else's
  claude.ai subscription. Change is small: swap the `query()` call in
  `matcher.js` and `changelog-summarizer.js`. Everything else stays.
- **Metrics dashboard.** Currently everything is in `bot.log`. A small
  Grafana / Prometheus setup (or just a static HTML page rendered from
  parsed logs) would show: replies posted per day, matcher confidence
  histogram, cache-refresh timings, per-channel event volume, missed-
  window detections.
- **Replace BM25 with embeddings** — only worth it if you measure a
  concrete recall improvement on YOUR corpus. BM25 is high-recall on
  technical/keyword text and adds zero dependencies. Embeddings add an
  embedding-model API dependency + vector storage. For corpuses under
  ~1000 threads, unlikely to be worth the complexity.
- **Multi-instance coordination.** If you ever need HA, the in-memory
  `handledMessages` Set becomes a race hazard across two nodes. Move it
  to Redis or a small SQLite table. Also worth a look: Slack Socket Mode
  allows multiple concurrent connections per app token, so scaling out is
  possible if load ever justifies it (right now one instance handles
  everything with headroom).
- **Better handling of mid-conversation helpdesk tickets.** Currently the
  ticket-dedup logic responds to the FIRST message we see per ticket. If
  the bot joined the channel mid-ticket, that first-seen message is
  usually mid-conversation and less useful for matching. A more
  sophisticated approach would look for the "ticket created" event or
  the earliest customer message per ticket. The seed-from-history logic
  on first boot mitigates but doesn't fully solve this.
- **Confluence page management** if the mirror gets promoted from
  prototype — either use HTML-comment markers to delimit a bot-managed
  region so manual edits above/below survive, or split into child pages
  (one per week) so each is independently authored.

---

## Notes for the next Claude agent

If you're a Claude agent picking this project up, read the repo's
`CLAUDE.md` before editing anything. Key highlights:

**Code conventions:**

- ES modules (`import`, not `require`).
- Node ≥ 18, no TypeScript build step.
- Deliberately three top-level deps: `@slack/bolt`,
  `@anthropic-ai/claude-agent-sdk`, `dotenv`. Adding a fourth needs a
  strong justification.
- Comment style: explain *why*, not *what*.
- Log tags use single-bracket prefixes for grep-ability (see the
  monitoring section above for the full list).
- `fs/promises` for hot paths, `fs` (sync) only for boot/shutdown code
  where blocking is fine.

**Standing rules from the user:**

- **Plan first for non-trivial work.** Propose A/B/C options with a
  recommendation before touching files. Trivial fixes (typo, one-line
  config) don't need a plan.
- **Stage git changes, don't commit.** Never push without explicit
  permission. If told to commit, branch first as
  `ENG-XXXXX_PascalCaseDescription` matching a Jira ticket.
- **Reuse before building.** Check `weekly-changelog.js`,
  `thread-cache.js`, etc. for existing helpers before adding a new one.
- **Prefer config over hardcoding.** Feature flags in `.env` are the
  right knob.
- **No documentation files unless asked.** This one was explicitly
  requested — that's the exception.
- **End-user awareness.** The bot talks to real SDK customers in
  `#sdk2-sim-support` and to the support team in the help-desk-mirror.
  Reply text should read as helpful, not condescending.

**Testing approach:**

- No formal test suite by design. To verify changes:
  1. `node --check <file.js>` — syntax check.
  2. BM25 sanity test offline:
     ```bash
     node -e "import('./thread-cache.js').then(async ({ThreadCache}) => {
       const c = new ThreadCache({ slackClient: null, channelIds: ['x'], historyDays: 90 });
       await c.load();
       console.log(c.searchByTerms('your test query', 5));
     });"
     ```
  3. Restart the bot (`.bot-stop` then relaunch), post a test question in
     the channel, and watch `[event] → [new] → [matcher] → [result] →
     chat.postMessage` in the log.
- Do NOT run the bot in two windows simultaneously — duplicate Socket
  Mode connections cause event round-robin routing and look broken.
- The `inspect-helpdesk-channel.js` script is a debug helper for
  inspecting message structure — useful when adding new filter logic.

**Slack API errors:** prefer `err.data?.error || err.message` for
friendly log output. Raw `err` objects from Bolt are huge and noisy.

**How to add a new event filter / handler:** Edit the `app.message` router
in `index.js`. Filters go before `handledMessages.add`; log a `[skip]`
with a reason. Don't ack/return without logging — silent skips make
production debugging painful.

**How to change what Claude sees per question:** Most edits go in
`matcher.js` (system prompt, schema, options) or `thread-cache.js`
`toContextDocument` (formatting / truncation limits). Keep both consistent
— if you change the `[N]` tag format, update `formatReply` in `index.js`
too.

**How to add another channel:** Add its ID to the `channelIds` array in
`index.js`. Decide whether it needs channel-specific filter logic (like
the helpdesk-mirror does) or shares the default `handleSupportMessage`
path. Delete `.thread-cache.json` to trigger a rebuild covering the new
channel — the boot code detects when `channelIds` grows and does a full
rebuild automatically.

**Speeding up first-boot rebuild:** The bottleneck is Slack rate limits.
Don't reduce the 1.2s inter-thread sleep without re-measuring against a
busy channel. The right knob is usually `MAX_MATCHER_CANDIDATES` or
`HISTORY_DAYS`, not the cache builder's cadence.

**Things NOT to do:**

- Don't commit `.env`, `.thread-cache.json`, or any of the persisted state files.
- Don't add a TypeScript build step.
- Don't import `fs` synchronously into hot paths — use `fs/promises`.
- Don't introduce a database. The on-disk JSON cache is intentionally
  simple. Multi-instance coordination is a bigger architectural
  conversation than a code change.
- Don't replace BM25 with embeddings without measuring first — see
  [Ways to improve](#ways-to-improve).
- Don't distribute a copy that authenticates via someone else's
  claude.ai subscription — switch to `ANTHROPIC_API_KEY` first.

Good luck.
