# CLAUDE.md

Standing instructions for AI agents working in this repo. Read this before
making changes — it captures non-obvious gotchas we hit while building this.

## What this project is

A Slackbot for `#sdk2-sim-support` that watches new questions, finds similar
past threads via Claude, and replies in-thread with citations + a suggested
solution. Source files live at the **repo root**, not in `src/`. The bot uses:

- **`@slack/bolt`** in Socket Mode (no public URL needed for local dev).
- **`@anthropic-ai/claude-agent-sdk`** to call Claude. Auth flows through the
  local `claude` CLI's login (Pro/Max subscription) — there is **no Anthropic
  API key** in this codebase by design.
- **Local BM25 lexical pre-filter** (in `thread-cache.js`) so per-call Claude
  payload stays ~15K tokens regardless of cache size.
- **`.thread-cache.json`** on disk for warm restarts and weekly incremental
  refreshes.

## File map

| File | Role |
|---|---|
| `index.js` | Slack event handler, main loop, weekly refresh scheduler. |
| `thread-cache.js` | Slack history fetcher, on-disk cache, BM25 search, incremental builder. |
| `matcher.js` | Calls Claude via Agent SDK, parses structured output. |
| `build-cache.js` | Standalone cache rebuilder for cron / manual runs. Supports `--incremental`. |
| `start-bot.ps1` / `stop-bot.ps1` | Windows launcher / killer scripts. |
| `.env` | Secrets and tunables. **Do not commit.** |
| `.thread-cache.json` | Persisted thread cache. Safe to delete — will be rebuilt on boot. |

## Critical gotchas (real bugs we hit)

1. **Claude Agent SDK `outputFormat` shape.** The SDK accepts:
   ```js
   outputFormat: { type: 'json_schema', schema }
   ```
   **Not** the OpenAI-style nested `{ type, json_schema: { name, strict, schema } }`.
   The SDK silently ignores the wrong shape and falls back to plain text, so
   `result.structured_output` is `undefined`. Symptom: `[matcher] no structured
   output returned`. See `matcher.js`.

2. **`systemPrompt` + `allowedTools: []` are both required.** If you omit
   `systemPrompt`, the SDK uses Claude Code's default coding-agent prompt, and
   the model tries to call tools (Read, Glob, etc.) that we've blocked. Result:
   `error_max_turns: 'Reached maximum number of turns'`. The current
   `matcher.js` passes a custom `systemPrompt` and `allowedTools: []`. Don't
   regress this.

3. **Windows process killing.** `Stop-Process` on the `npm` wrapper does
   **not** kill the child `node.exe` — leaks zombie processes that keep their
   Socket Mode WebSocket open. Slack then round-robins events across all
   connections (we've seen `num_connections: 8`), and most events go to dead
   processes. Always kill the actual `node.exe` PID:
   ```powershell
   Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
     Where-Object { $_.CommandLine -match 'index\.js' } |
     ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
   ```
   Or use `stop-bot.ps1`.

4. **Slack rate limits during bulk builds.** Tier 3 endpoints
   (`conversations.history`, `conversations.replies`) cap at ~50/min. The
   first build for `HISTORY_DAYS=360` is ~400 threads × 1 reply call each.
   `build()` sleeps 1.2s **between every thread** (not every 10) to stay under
   the limit. Bursting and relying on the SDK's `retry-after` retries is much
   slower in practice — we measured >30 minutes vs. ~10 minutes throttled.
   Don't change to a faster cadence without explicit testing against a busy
   channel.

5. **Permalinks are fetched lazily, not during bulk build.** Per-thread
   `chat.getPermalink` calls double the API load. `build()` sets `permalink:
   ''` and `cache.getPermalink(index)` resolves on demand at reply time. The
   resolved permalink is cached back into the in-memory thread (and persisted
   on the next `save()`).

6. **BM25 prefilter preserves original indices.** `cache.toContextDocument({
   indices })` renders only the chosen threads but tags each block with its
   **original** index, so the matcher's `[N]` references still resolve via
   `cache.getByIndex(N)`. Don't renumber.

7. **`HISTORY_DAYS` shrink does not auto-trim.** `coverageGrew` triggers a
   full rebuild only when the value increases. If someone lowers
   `HISTORY_DAYS`, manually delete `.thread-cache.json` to force a rebuild
   (or let the next weekly incremental trim it via the cutoff filter).

## Code conventions

- **ESM** (`"type": "module"` in `package.json`). Use `import` not `require`.
- **Node ≥ 18.** No TypeScript.
- **No new dependencies without a clear reason.** This codebase deliberately
  has only `@slack/bolt`, `@anthropic-ai/claude-agent-sdk`, and `dotenv`.
- **Comment style:** explain *why*, not *what*. Don't narrate
  obvious code.
- **Log tags:** use single-bracket prefixes for grep-ability:
  - `[boot]` startup / shutdown / scheduling
  - `[cache]` cache build / load / search / save
  - `[event]` raw inbound Slack message events
  - `[new]` events that passed all filters and will be processed
  - `[skip]` events filtered out (with reason)
  - `[matcher]` Claude calls and their results
  - `[result]` match outcomes
  - `[error]` recoverable handler failures
  - `[fatal]` unrecoverable boot/runtime errors
- **Slack API errors:** prefer `err.data?.error || err.message` for friendly
  log output (the raw `err` object is huge and noisy).

## Testing changes

There is no formal test suite. To verify changes:

1. **Syntax check:** `node --check index.js` (and the other top-level files).
2. **BM25 sanity test** (offline, against the live cache):
   ```bash
   node -e "import('./thread-cache.js').then(async ({ ThreadCache }) => {
     const c = new ThreadCache({ slackClient: null, channelId: 'x', historyDays: 90 });
     await c.load();
     console.log(c.searchByTerms('your test query here', 5));
   });"
   ```
3. **End-to-end:** Restart the bot (`stop-bot.ps1` then `start-bot.ps1`), post
   a test question in `#sdk2-sim-support`, and watch the terminal for the
   `[event] → [new] → [matcher] → [result] → chat.postMessage` chain.

Do **not** run the bot in two windows simultaneously — the duplicate Socket
Mode connections cause event delivery to round-robin and look broken.

## Configuration (`.env`)

| Variable | Required | Default | Notes |
|---|---|---|---|
| `SLACK_BOT_TOKEN` | yes | — | `xoxb-...`, from OAuth & Permissions. |
| `SLACK_APP_TOKEN` | Socket Mode only | — | `xapp-...`, from Socket Mode page. |
| `SLACK_SIGNING_SECRET` | HTTP mode only | — | From Basic Information. |
| `SUPPORT_CHANNEL_ID` | yes | — | Starts with `C`. |
| `HISTORY_DAYS` | no | 360 | First-boot rebuild scales with this. |
| `CONFIDENCE_THRESHOLD` | no | 0.55 | 0–1 match score gate. |
| `MAX_MATCHER_CANDIDATES` | no | 50 | BM25 top-N sent to Claude. |
| `REBUILD_INTERVAL_DAYS` | no | 7 | Weekly auto-refresh + boot staleness threshold. |
| `USE_SOCKET_MODE` | no | true | Set `false` for HTTP / `PORT` deploys. |

## Common tasks

### "Add a new event filter / handler"
Edit `app.message(...)` in `index.js`. Filters go before `handledMessages.add`,
log a `[skip]` with a reason. Don't ack/return without logging — silent skips
make production debugging painful.

### "Change what Claude sees per question"
Most edits go in `matcher.js` (system prompt, schema, options) or
`thread-cache.js` `toContextDocument` (formatting / truncation limits). Keep
both consistent: if you change the `[N]` tag format, update `formatReply` in
`index.js` too.

### "Speed up first-boot rebuild"
The bottleneck is Slack rate limits, not our code. Don't reduce the 1.2s
inter-thread sleep without re-measuring against a busy channel. The right
optimization is usually `MAX_MATCHER_CANDIDATES` or `HISTORY_DAYS`, not
`build()` cadence.

### "Switch off the Pro/Max subscription auth to API auth"
Change the `query()` call in `matcher.js` to authenticate via `ANTHROPIC_API_KEY`
or AWS Bedrock instead. This is required before any team-facing deployment —
Anthropic's terms don't allow distributing apps that authenticate via someone
else's claude.ai subscription. Slack/cache code stays unchanged.

## Things to **not** do

- Don't commit `.env` or `.thread-cache.json`.
- Don't update git config or run destructive git commands without explicit
  user request.
- Don't add a TypeScript build step — this codebase is intentionally plain JS
  for fast edit/run iteration.
- Don't import `fs` synchronously into hot paths — `fs/promises` only.
- Don't introduce a database — the on-disk JSON cache is intentionally simple.
  If you need multi-instance coordination, that's a bigger architectural
  conversation than a code change.
- Don't replace BM25 with embeddings without measuring — BM25 is high-recall
  on technical/keyword text and adds zero dependencies. Embeddings need an
  embedding model API + vector storage and likely won't beat BM25 enough to
  justify the complexity for this corpus size (≤ ~1,000 threads).
