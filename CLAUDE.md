# CLAUDE.md

Standing instructions for AI agents working in this repo. Read this before
making changes — it captures non-obvious gotchas we hit while building this.

## What this project is

A Slackbot for `#sdk2-sim-support` running **two independent services** out
of one process. Source files live at the **repo root**, not in `src/`.

**Service 1 — Similar-thread matcher** (original feature):
Watches new questions, finds similar past threads via Claude, replies
in-thread with citations + a suggested solution. With `DOCS_REPLIES` set,
it also searches the SDK docs site (transfr-inc.github.io) and can cite
doc pages, or answer from docs alone. Newer information wins when sources
disagree.

**Service 2 — Weekly SDK changelog** (added later):
Every Friday at 5pm ET (configurable), pulls merged PRs to `develop` from
the four SDK repos plus Jira tickets resolved that week, has Claude write
end-user-facing summaries grouped by theme, attributes each item to its
authors + reviewers, and posts to `#sdk2-sim-support`. Independent of the
matcher — disabled at boot if `JIRA_API_TOKEN` is unset.

Shared infrastructure:

- **`@slack/bolt`** in Socket Mode (no public URL needed for local dev).
- **`@anthropic-ai/claude-agent-sdk`** to call Claude. Auth flows through the
  local `claude` CLI's login (Pro/Max subscription) — there is **no Anthropic
  API key** in this codebase by design.
- **Local BM25 lexical pre-filter** (`bm25.js`, used by `thread-cache.js` and
  `docs-cache.js`) so per-call Claude payload stays ~15–20K tokens regardless
  of cache size.
- **`.thread-cache.json`** on disk for warm restarts and weekly incremental
  refreshes.
- **`gh` CLI** (locally authenticated, separate from Claude auth) for GitHub
  data — see Service 2 gotchas below.
- **Atlassian REST API** with email + API token for Jira data.

## File map

| File | Role |
|---|---|
| `index.js` | Boot, Slack event handler, both schedulers wired up. |
| `thread-cache.js` | Slack history fetcher, on-disk cache, BM25 search, incremental builder. |
| `docs-cache.js` | Service 1 — SDK docs copy built from the docs site's `index.json`, chunked BM25 search, page freshness. |
| `bm25.js` | Shared BM25 index + tokenizer for threads and docs. |
| `matcher.js` | Service 1 — calls Claude via Agent SDK, parses structured output. |
| `reply-format.js` | Service 1 — builds the threaded Slack reply (threads + docs, newest first). |
| `weekly-changelog.js` | Service 2 — fetches PRs/Jira, resolves users, renders, posts. Also exports `scheduleWeeklyChangelog()`. |
| `changelog-summarizer.js` | Service 2 — Claude wrapper that turns raw bundle into grouped summaries. |
| `confluence-publisher.js` | **Prototype** (branch `prototype/confluence-archive`) — mirrors each week's changelog to a single Confluence page. Activated by setting `CONFLUENCE_SPACE_KEY`. |
| `run-changelog.js` | Standalone runner (`npm run changelog`, supports `--dry-run`). |
| `build-cache.js` | Standalone cache rebuilder for cron / manual runs. Supports `--incremental`. |
| `start-bot.ps1` / `stop-bot.ps1` | Windows launcher / killer scripts. |
| `.env` | Secrets and tunables. **Do not commit.** |
| `.thread-cache.json` | Persisted thread cache. Safe to delete — will be rebuilt on boot. |
| `.docs-cache.json` | Persisted docs copy + ETag. Safe to delete — refetched on boot. |
| `.docs-shadow.jsonl` | Shadow mode: one line per docs-only reply the bot would have posted. Review it before switching `DOCS_REPLIES=on`. |
| `.user-map.json` | Service 2 cache of GitHub login → Slack ID and Jira accountId → Slack ID. Safe to delete (rebuilt on next run, but takes longer). |
| `.changelog-last-fire.json` | Service 2 idempotency guard so a restart inside the firing window doesn't double-post. Safe to delete. |
| `.confluence-history.json` | (Prototype) Local cache of every published week's HTML. The bot re-renders the full Confluence page from this each Friday. Safe to delete only if the Confluence page is also reset. |
| `.confluence-page.json` | (Prototype) Cached Confluence page id so we don't re-search by title each week. Safe to delete. |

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

8. **(Service 2) The `@​Name` mention format is intentional.** The render
   uses `@` + a zero-width space (U+200B) + the display name. It looks like
   a Slack mention but does NOT trigger a notification. We chose this over
   real `<@USERID>` mentions to avoid pinging 5–7 people every Friday for
   a low-urgency post. If you ever switch to live mentions, route them
   through a thread reply, not the parent message.

9. **(Service 2) Claude does NOT do attribution.** The summarizer returns
   groups + summaries + which PR/ticket IDs each item references. The
   renderer in `weekly-changelog.js` mechanically derives builders/reviewers
   from the original PR + ticket data. This was deliberate: when Claude was
   given person names in the bundle, it occasionally swapped them or
   invented reviewer credits. Keep this separation.

10. **(Service 2) The Jira `componentMatch()` JQL function is not enabled
    on the transfrvr.atlassian.net instance.** Confirmed empirically: the
    query returned zero issues even when `component = "SDK-Core"` returned
    them. We list each SDK component by name in `fetchSdkTicketsResolvedSince`.
    If a new SDK-* component is created, add it to that list.

11. **(Service 2) PR review states matter for credits.** The renderer
    counts reviewers whose latest review is `APPROVED`, `CHANGES_REQUESTED`,
    or `DISMISSED` — and skips `COMMENTED` / `PENDING` plus self-reviews
    (the PR author commenting on their own PR). DISMISSED reviews are still
    a real review of the code, so they get credit; the user explicitly asked
    for this. Don't drop them.

12. **(Service 2) Scheduler uses minute-poll, not setTimeout to a target
    time.** `scheduleWeeklyChangelog` ticks every 60s, checks if it's
    inside the [fireHour, fireHour+1) window in the configured timezone on
    the configured day, and gates with a `lastFireDate` file so a restart
    in the firing window can't double-post. This is more robust to DST,
    clock drift, and process restarts than computing ms-until-next-Friday.
    **Two guards** stop duplicate fires:
    (a) An in-process `inFlight` boolean set synchronously at the top of
    each tick — needed because the pipeline takes 30–60s while the poll is
    60s, so without the flag two ticks can both pass `dueDateOrNull` before
    either finishes. We hit this in production on May 1, 2026 (laptop slept
    through the firing window, woke up, and posted twice).
    (b) `LAST_FIRE_PATH` is written **before** `run()`, not after — so a
    process crash mid-run or a concurrent bot instance can't refire today.
    Tradeoff: a `run()` failure means we miss this week's post; recover
    with `npm run changelog`.

13. **(Service 2) `gh` must be on PATH at the bot's runtime.** On Windows
    the installer puts it at `C:\Program Files\GitHub CLI`. If you launch
    the bot from a fresh PowerShell that hasn't refreshed PATH, the bot
    will throw `gh pr list failed`. `start-bot.ps1` opens a new shell so
    this is rarely an issue, but worth knowing if you launch via VS Code
    integrated terminal in a long-lived window.

14. **(Prototype, Confluence mirror) The bot OWNS the Confluence page.**
    Every Friday `confluence-publisher.js` re-renders the entire page body
    from `.confluence-history.json` (the local source of truth) and PUTs
    it. Manual edits in Confluence between Fridays will be **overwritten**.
    This was a deliberate choice: parsing-and-merging the live storage
    format is brittle across Confluence quirks, and this is a prototype.
    If we promote it, revisit by either (a) using HTML comment markers to
    delimit a bot-managed region, or (b) splitting per-week into child
    pages so each is independently authored.

15. **(Prototype, Confluence mirror) Failures to publish to Confluence
    are non-fatal.** The Slack post is the user-facing artifact and we
    don't roll it back if Confluence fails. The error is logged with
    `[error]` prefix and the run completes successfully. Don't change
    this — Confluence flakiness shouldn't block the weekly Slack post.

16. **(Service 2) Develop release versions come from `transfrbot`.**
    `extractDevelopVersion` in `weekly-changelog.js` scans PR comments for
    the semantic-release notice "included in version X.Y.Z-develop.NN" and
    surfaces only the develop pre-release (per user instruction — stable
    releases are intentionally hidden). Two real-world cases the code
    handles: (a) PR has both develop and stable comments (most common —
    we want the develop one, which always appears first chronologically);
    (b) PR has only a stable comment (e.g. QATools #4 in the May 1 2026
    run) — we render the PR link with no `(version)` suffix. Match is
    by content pattern, not author name, so a future bot rename doesn't
    break attribution. If semantic-release ever changes its phrasing,
    update the regex here and update both renderers (Slack +
    Confluence).

17. **(Docs) The docs come from DocFX's search index, not a crawl.**
    `GET <site>/index.json` returns the full text of every page in one
    request (~6.5 MB). Only `guides/` pages are kept; the ~3,400 generated
    API pages swamp BM25 with type-name hits. Each page's text starts with
    the docs build's badge (`N checks passing · <tier> · against
    <package>@<sha> · <date>` or `Not machine-checked · <tier>`), which
    `_parsePage` lifts into `checks` / `checkedAgainst` / `asOf` and strips
    from the body. If the docs build changes the badge wording, pages still
    load but lose their dates — check `[docs] fetched N pages (M
    machine-checked)` after a docs redesign. A fetch that parses to zero
    pages is treated as a failure and the previous copy is kept.

18. **(Docs) Unchecked pages are undated on purpose.** Most "Not
    machine-checked" pages are prose ported from the old ProProfs help
    site, so the site's publish date would make them look newer than any
    thread. `asOf` is the badge's check date, else a "Last reviewed:" date
    in the page, else `null`. The matcher is told `as_of=unknown` pages
    may be older than recent threads, and `reply-format.js` sorts them
    last. Don't backfill `asOf` from the site's Last-Modified header.

19. **(Docs) `DOCS_REPLIES` gates the new behavior.** `off` = threads
    only. `shadow` = docs are sent to Claude and appear in replies that
    already have a thread match, but a docs-only answer is appended to
    `.docs-shadow.jsonl` instead of posted. `on` = docs-only answers post.
    Docs-only answers reach external customers in the help-desk mirror, so
    review the shadow log before flipping to `on`.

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
  - `[matcher]` Service 1 Claude calls and their results
  - `[result]` match outcomes
  - `[docs]` docs fetch / refresh and shadow-mode decisions
  - `[changelog]` Service 2 pipeline progress
  - `[changelog-summarizer]` Service 2 Claude calls
  - `[user-map]` Service 2 GitHub/Jira → Slack identity resolution
  - `[confluence]` Prototype Confluence mirror progress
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
| `DOCS_REPLIES` | no | `off` | `off` / `shadow` / `on` — see gotcha 19. |
| `DOCS_SITE_URL` | no | `https://transfr-inc.github.io` | DocFX site root; must serve `/index.json`. |
| `DOCS_CONFIDENCE_THRESHOLD` | no | 0.7 | Doc match gate. Stricter than threads because a doc match can post on its own. |
| `MAX_DOC_CANDIDATES` | no | 8 | BM25 top-N doc pages sent to Claude (one ~1.5K-char excerpt each). |
| `DOCS_REFRESH_HOURS` | no | 24 | Re-fetch interval; unchanged site costs one 304. |
| `JIRA_EMAIL` | for Service 2 | — | Atlassian account email that owns the API token. |
| `JIRA_API_TOKEN` | for Service 2 | — | id.atlassian.com → Manage Account → Security → API tokens. **Service 2 stays disabled if unset.** |
| `JIRA_BASE_URL` | no | `https://transfrvr.atlassian.net` | — |
| `GITHUB_ORG` | no | `Transfr-Inc` | — |
| `CHANGELOG_REPOS` | no | the four SDK repos | Comma-separated. |
| `CHANGELOG_CHANNEL_ID` | no | `SUPPORT_CHANNEL_ID` | Where to post the weekly changelog. |
| `CHANGELOG_FIRE_DAY` | no | `Fri` | 3-letter en-US weekday. |
| `CHANGELOG_FIRE_HOUR` | no | 17 | Hour-of-day, 0–23. |
| `CHANGELOG_TIMEZONE` | no | `America/New_York` | IANA TZ name. |
| `CHANGELOG_DAYS_BACK` | no | 7 | Window size. Match this to your fire cadence. |
| `CONFLUENCE_SPACE_KEY` | for prototype | — | Confluence space key (e.g. `SDK`). **Unset = Confluence mirror disabled.** |
| `CONFLUENCE_PAGE_TITLE` | no | `SDK Weekly Changelog` | Title of the aggregate page. |
| `CONFLUENCE_PARENT_PAGE_ID` | no | — | If set, new page is created under this parent. Only used the first time. |

## Common tasks

### "Add a new event filter / handler"
Edit `app.message(...)` in `index.js`. Filters go before `handledMessages.add`,
log a `[skip]` with a reason. Don't ack/return without logging — silent skips
make production debugging painful.

### "Change what Claude sees per question"
Most edits go in `matcher.js` (system prompt, schema, options) or
`thread-cache.js` `toContextDocument` (formatting / truncation limits). Keep
both consistent: if you change the `[N]` tag format, update `formatReply` in
`reply-format.js` too. Docs excerpts are rendered by `docs-cache.js`
`toContextDocument` as `[D<N>]`; the matcher returns those in `docMatches`.

### "Speed up first-boot rebuild"
The bottleneck is Slack rate limits, not our code. Don't reduce the 1.2s
inter-thread sleep without re-measuring against a busy channel. The right
optimization is usually `MAX_MATCHER_CANDIDATES` or `HISTORY_DAYS`, not
`build()` cadence.

### "Switch off the Pro/Max subscription auth to API auth"
Change the `query()` call in `matcher.js` **and** `changelog-summarizer.js`
to authenticate via `ANTHROPIC_API_KEY` or AWS Bedrock instead. This is
required before any team-facing deployment — Anthropic's terms don't allow
distributing apps that authenticate via someone else's claude.ai
subscription. Slack/cache code stays unchanged.

### "Run the weekly changelog manually"
```
npm run changelog                # post to the configured channel
npm run changelog -- --dry-run   # render to stdout, don't post
```
Useful for sanity-checking output before Friday, or for catching up if the
bot was down at fire time.

### "Add a new SDK repo to the changelog"
Add it to `CHANGELOG_REPOS` in `.env`, comma-separated. No code change needed.
If the repo's primary integration branch isn't `develop`, you'll need to edit
the `--base develop` flag in `fetchMergedPrs` — for now the assumption is hard-coded.

### "A contributor's name doesn't show up in attributions"
Check `.user-map.json` for an entry with `slackId: null`. The resolver tries:
(1) `gh api users/<login>` for a real-name lookup, then
(2) Slack `users.lookupByEmail` if GitHub returned a public email, then
(3) Slack `users.list` scan matching display name.
If all three fail (private GitHub email + Slack display name doesn't match the
GitHub real name), the safest fix is to manually edit `.user-map.json` once
and the bot will respect it from then on.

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
