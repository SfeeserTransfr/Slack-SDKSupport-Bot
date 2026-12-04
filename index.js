import 'dotenv/config';
import fs from 'fs';
import { appendFile } from 'fs/promises';
import bolt from '@slack/bolt';
const { App, LogLevel } = bolt;
import { ThreadCache } from './thread-cache.js';
import { DocsCache } from './docs-cache.js';
import { SimilarityMatcher } from './matcher.js';
import { formatReply } from './reply-format.js';
import { runWeeklyChangelog, scheduleWeeklyChangelog } from './weekly-changelog.js';
import { parseHelpdeskMessage } from './helpdesk-handler.js';
import { HelpdeskState } from './helpdesk-state.js';
import { BotReplyTracker } from './bot-replies.js';

const {
  SLACK_BOT_TOKEN,
  SLACK_APP_TOKEN,
  SLACK_SIGNING_SECRET,
  SUPPORT_CHANNEL_ID,
  HELPDESK_CHANNEL_ID,
  HISTORY_DAYS = '360',
  CONFIDENCE_THRESHOLD = '0.55',
  MAX_MATCHER_CANDIDATES = '50',
  REBUILD_INTERVAL_DAYS = '7',
  USE_SOCKET_MODE = 'true',
  PORT = '3000',
  // SDK docs site as a second source for the matcher.
  //   off    — threads only (previous behavior)
  //   shadow — docs enrich thread replies; docs-only answers are logged to
  //            .docs-shadow.jsonl instead of posted
  //   on     — docs-only answers are posted too
  DOCS_REPLIES = 'off',
  DOCS_SITE_URL = 'https://transfr-inc.github.io',
  DOCS_CONFIDENCE_THRESHOLD = '0.7',
  MAX_DOC_CANDIDATES = '8',
  DOCS_REFRESH_HOURS = '24',
  // Weekly changelog (second service). All optional — if JIRA_API_TOKEN is
  // unset, the scheduler logs a warning at boot and stays disabled.
  CHANGELOG_CHANNEL_ID,
  CHANGELOG_TIMEZONE = 'America/New_York',
  CHANGELOG_FIRE_DAY = 'Fri',
  CHANGELOG_FIRE_HOUR = '17',
  CHANGELOG_DAYS_BACK = '7',
  CHANGELOG_REPOS,
  GITHUB_ORG = 'Transfr-Inc',
  JIRA_EMAIL,
  JIRA_API_TOKEN,
  JIRA_BASE_URL = 'https://transfrvr.atlassian.net',
  // Confluence mirror (prototype). Leave CONFLUENCE_SPACE_KEY unset to disable.
  CONFLUENCE_SPACE_KEY,
  CONFLUENCE_PAGE_TITLE,
  CONFLUENCE_PARENT_PAGE_ID,
} = process.env;

const historyDays = parseInt(HISTORY_DAYS, 10);
const maxCandidates = parseInt(MAX_MATCHER_CANDIDATES, 10);
const rebuildIntervalDays = parseInt(REBUILD_INTERVAL_DAYS, 10);
const rebuildIntervalMs = rebuildIntervalDays * 24 * 60 * 60 * 1000;
const maxDocCandidates = parseInt(MAX_DOC_CANDIDATES, 10);
const docsRefreshMs = parseFloat(DOCS_REFRESH_HOURS) * 60 * 60 * 1000;
const DOCS_SHADOW_PATH = '.docs-shadow.jsonl';

let docsMode = DOCS_REPLIES.trim().toLowerCase();
if (!['off', 'shadow', 'on'].includes(docsMode)) {
  console.warn(`[boot] DOCS_REPLIES="${DOCS_REPLIES}" is not off|shadow|on — treating as off`);
  docsMode = 'off';
}

// Fail fast if anything's missing — these errors are way easier to debug at startup.
// Note: no Anthropic credentials needed here. The matcher uses your local Claude Code
// auth (your Pro/Max subscription) via the Agent SDK.
for (const [k, v] of Object.entries({
  SLACK_BOT_TOKEN,
  SUPPORT_CHANNEL_ID,
})) {
  if (!v) throw new Error(`Missing required env var: ${k}`);
}

const useSocket = USE_SOCKET_MODE === 'true';
const app = new App({
  token: SLACK_BOT_TOKEN,
  signingSecret: SLACK_SIGNING_SECRET,
  socketMode: useSocket,
  appToken: useSocket ? SLACK_APP_TOKEN : undefined,
  logLevel: LogLevel.DEBUG,
});

// --- Graceful shutdown -------------------------------------------------------
// Without this, force-killing the bot (Stop-Process -Force, taskkill /f, etc.)
// drops the Slack WebSocket without sending a close-frame. Slack then takes
// minutes-to-hours to GC the dead connection slot, and in the meantime
// `num_connections` for this app token slowly accumulates — visible in the
// hello messages as `num_connections: N` rising over time.
//
// The fix: catch shutdown signals, call `app.stop()`, exit cleanly. Slack
// frees the slot immediately. We also poll a `.bot-stop` file as a cross-
// platform fallback for environments where signaling a detached/hidden
// process is awkward (Windows console apps without a console attached).
const STOP_FILE = '.bot-stop';
// Clear any stale stop-file from a prior run so the bot doesn't shut down
// the instant it boots.
try { fs.unlinkSync(STOP_FILE); } catch (_) { /* not there, fine */ }

let shuttingDown = false;
async function gracefulShutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[shutdown] received ${signal} — closing Slack connection...`);
  try {
    await app.stop();
    console.log('[shutdown] Slack connection closed cleanly');
  } catch (err) {
    console.error(`[shutdown] app.stop() error: ${err.message}`);
  }
  try { fs.unlinkSync(STOP_FILE); } catch (_) {}
  process.exit(0);
}

process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGBREAK', () => gracefulShutdown('SIGBREAK'));

// Poll for the stop-file. .unref() so this timer doesn't keep the event
// loop alive on its own. 2s cadence is a balance: graceful enough that the
// launcher script doesn't have to wait long, light enough to be invisible
// in CPU usage.
setInterval(() => {
  if (fs.existsSync(STOP_FILE)) {
    gracefulShutdown('STOP_FILE');
  }
}, 2000).unref();

// Catch otherwise-unhandled errors so we get a stack trace in bot.log
// before the process dies. Before this guard, the bot could disappear
// mid-operation with no breadcrumbs (which is exactly what just happened
// during a scheduled cache refresh). We still exit — the process is in an
// undefined state — we just want to know WHY next time.
process.on('uncaughtException', (err) => {
  console.error('[fatal] uncaughtException:', err && err.stack ? err.stack : err);
  process.exit(1);
});
process.on('unhandledRejection', (reason) => {
  console.error('[fatal] unhandledRejection:', reason && reason.stack ? reason.stack : reason);
  process.exit(1);
});

// Heartbeat — `.bot-heartbeat` mtime gets bumped every 30s, so a watchdog
// (or me, manually) can distinguish "PID alive but event loop frozen" from
// "actually processing events." A PID check alone doesn't catch hangs.
const HEARTBEAT_FILE = '.bot-heartbeat';
function writeHeartbeat() {
  try { fs.writeFileSync(HEARTBEAT_FILE, String(Date.now())); } catch (_) {}
}
writeHeartbeat(); // Initial write so the file exists from boot.
setInterval(writeHeartbeat, 30000).unref();
// ----------------------------------------------------------------------------

// Build the channel set for the cache. Both channels feed the same shared
// cache so the matcher can pull cross-channel context (a customer question in
// the helpdesk mirror can match a resolution from the live SDK channel and
// vice versa). Helpdesk is optional — if HELPDESK_CHANNEL_ID is unset, the
// bot only watches the original channel.
const channelIds = [SUPPORT_CHANNEL_ID];
const channelLabels = { [SUPPORT_CHANNEL_ID]: 'sdk-support' };
if (HELPDESK_CHANNEL_ID) {
  channelIds.push(HELPDESK_CHANNEL_ID);
  channelLabels[HELPDESK_CHANNEL_ID] = 'helpdesk-mirror';
}

const cache = new ThreadCache({
  slackClient: app.client,
  channelIds,
  channelLabels,
  historyDays,
});

const docs = new DocsCache({ siteUrl: DOCS_SITE_URL });

const matcher = new SimilarityMatcher({
  threshold: parseFloat(CONFIDENCE_THRESHOLD),
  docsThreshold: parseFloat(DOCS_CONFIDENCE_THRESHOLD),
});

// Helpdesk state: tracks ticket IDs we've already responded to. Lazily loaded
// in the boot block; only used when HELPDESK_CHANNEL_ID is configured.
const helpdeskState = HELPDESK_CHANNEL_ID ? new HelpdeskState() : null;

// Bot-reply tracker: lets us auto-delete our threaded reply when the user
// deletes their original question, so we don't leave a citation orphaned
// under a tombstoned parent.
const botReplies = new BotReplyTracker();

// Track which messages we've already responded to, in memory.
// (For multi-instance deploys, swap this for Redis or a DB.)
const handledMessages = new Set();

/**
 * Listen for new messages across all configured channels.
 *
 * Routing:
 *   - SUPPORT_CHANNEL_ID    → handleSupportMessage   (live SDK support channel)
 *   - HELPDESK_CHANNEL_ID   → handleHelpdeskMessage  (ProProfs forwards)
 *   - any other channel     → ignored
 *
 * Both handlers ultimately call `respondWithMatches` for the BM25 + Claude +
 * post-reply pipeline; they only differ in the channel-specific filter logic
 * applied before that.
 */
app.message(async ({ message, client, logger }) => {
  logger.info(
    `[event] channel=${message.channel} ts=${message.ts} thread_ts=${message.thread_ts || '-'} subtype=${message.subtype || '-'} bot_id=${message.bot_id || '-'} text="${(message.text || '').slice(0, 60)}"`,
  );

  // Detect deletions BEFORE the channel-specific filtering kicks in. Slack
  // signals a delete two ways depending on the message type:
  //   - subtype === 'message_deleted' (older style)
  //   - subtype === 'message_changed' AND inner message.subtype === 'tombstone'
  // Both forms expose the original message via `previous_message`.
  const isDeletion =
    message.subtype === 'message_deleted' ||
    (message.subtype === 'message_changed' && message.message?.subtype === 'tombstone');
  if (isDeletion) {
    const deletedTs = message.previous_message?.ts || message.deleted_ts;
    if (deletedTs) {
      await maybeCleanupBotReply({ channel: message.channel, parentTs: deletedTs, client, logger });
    }
    return;
  }

  if (message.channel === SUPPORT_CHANNEL_ID) {
    return handleSupportMessage({ message, client, logger });
  }
  if (HELPDESK_CHANNEL_ID && message.channel === HELPDESK_CHANNEL_ID) {
    return handleHelpdeskMessage({ message, client, logger });
  }
  logger.info(`[skip] wrong channel (got ${message.channel})`);
});

/**
 * When a user deletes a question we replied to, delete our threaded reply.
 * No-op if we never replied to that parent, or if our reply was already
 * gone (manually deleted, etc.) — both are normal.
 */
async function maybeCleanupBotReply({ channel, parentTs, client, logger }) {
  const entry = botReplies.lookup(channel, parentTs);
  if (!entry) return;
  try {
    await client.chat.delete({ channel, ts: entry.botReplyTs });
    logger.info(`[cleanup] deleted bot reply ${entry.botReplyTs} (parent ${parentTs} was deleted)`);
  } catch (err) {
    const code = err.data?.error || err.message;
    // message_not_found / cant_delete_message are fine — nothing to clean up.
    if (code === 'message_not_found' || code === 'cant_delete_message') {
      logger.info(`[cleanup] bot reply ${entry.botReplyTs} already gone (${code})`);
    } else {
      logger.warn(`[cleanup] failed to delete bot reply ${entry.botReplyTs}: ${code}`);
    }
  }
  await botReplies.forget(channel, parentTs);
}

/**
 * Original SDK support channel: filter out non-top-level / non-human messages,
 * then run the BM25 + Claude pipeline.
 */
async function handleSupportMessage({ message, client, logger }) {
  if (message.thread_ts && message.thread_ts !== message.ts) {
    logger.info('[skip] thread reply, not top-level');
    return;
  }

  // Always skip messages from other bots (including ourselves).
  if (message.bot_id) {
    logger.info(`[skip] bot_id=${message.bot_id}`);
    return;
  }
  // Allow `file_share` through — users in a support channel routinely attach
  // screenshots to legitimate questions, and the caption lives in `text`.
  // Skip all other subtypes (edits, deletions, joins, etc.). The min-length
  // check below will still drop screenshot-only posts with no caption.
  if (message.subtype && message.subtype !== 'file_share') {
    logger.info(`[skip] subtype=${message.subtype}`);
    return;
  }

  if (handledMessages.has(message.ts)) {
    logger.info('[skip] duplicate event (already handled)');
    return;
  }
  handledMessages.add(message.ts);

  const text = (message.text || '').trim();
  if (text.length < 20) {
    logger.info(`[skip] message too short (${text.length} chars): "${text}"`);
    return;
  }

  logger.info(`[new] ${message.ts}: ${text.slice(0, 80)}...`);

  try {
    await respondWithMatches({
      client,
      logger,
      channel: message.channel,
      threadTs: message.ts,
      questionText: text,
      cacheUpsert: { ts: message.ts, channelId: message.channel, user: message.user, text },
    });
  } catch (err) {
    logger.error('[error] handler failed:', err);
  }
}

/**
 * Helpdesk-mirror channel: every message comes from the same ProProfs
 * forwarding bot, so we identify message TYPE by content patterns, not by
 * subtype/bot_id. We respond once per ticket (to the first message we see)
 * and only when that message is from the customer, not the support team.
 */
async function handleHelpdeskMessage({ message, client, logger }) {
  // Channel-join, etc. — anything without a parsable ProProfs template is dropped.
  const parsed = parseHelpdeskMessage(message.text || '');
  if (!parsed) {
    logger.info('[helpdesk-skip] not a ProProfs forward');
    return;
  }

  const { ticketId, title, newContent, isSupportReply } = parsed;

  if (helpdeskState.hasSeen(ticketId)) {
    logger.info(`[helpdesk-skip] ticket #${ticketId} already handled`);
    return;
  }

  // Don't add support replies to the seen set — if the very first thing we
  // see for a ticket is a support reply (rare; usually means the customer
  // ticket existed before the bot joined the channel), we'd rather wait for
  // a real customer message and respond to that one.
  if (isSupportReply) {
    logger.info(`[helpdesk-skip] ticket #${ticketId} — first-seen msg is a support reply`);
    return;
  }

  if (newContent.length < 20) {
    logger.info(`[helpdesk-skip] ticket #${ticketId} — newContent too short (${newContent.length} chars)`);
    return;
  }

  // Mark seen BEFORE the matcher call so a parallel re-delivery / restart
  // can't trigger a duplicate response.
  await helpdeskState.markSeen(ticketId);

  // Combine title + new content as the matcher's question text. The title
  // describes the original ticket subject (still relevant for matching);
  // newContent is the customer's latest message.
  const questionText = `${title}: ${newContent}`;

  logger.info(`[helpdesk-new] ticket=#${ticketId} title="${title.slice(0, 60)}"`);

  try {
    await respondWithMatches({
      client,
      logger,
      channel: message.channel,
      threadTs: message.ts,
      questionText,
      cacheUpsert: {
        ts: message.ts,
        channelId: message.channel,
        user: message.user || message.bot_id || 'helpdesk',
        text: questionText,
      },
    });
  } catch (err) {
    logger.error('[error] helpdesk handler failed:', err);
  }
}

/**
 * Shared pipeline: BM25 prefilter → Claude matcher → threaded reply →
 * upsert into cache. Both channel handlers funnel here.
 */
async function respondWithMatches({ client, logger, channel, threadTs, questionText, cacheUpsert }) {
  const useDocs = docsMode !== 'off' && docs.ready;
  if (cache.threads.length === 0 && !useDocs) {
    logger.warn('[skip] empty cache — nothing to match against yet');
    return;
  }

  // Cheap lexical pre-filter: pick the top-N candidates by BM25 so we only
  // ship a small slice of channel history (and of the docs) to Claude. Saves
  // tokens, keeps latency stable as the cache grows.
  const candidates = cache.searchByTerms(questionText, maxCandidates);
  const docCandidates = useDocs ? docs.search(questionText, maxDocCandidates) : [];
  if (candidates.length === 0 && docCandidates.length === 0) {
    logger.info('[result] no lexical candidates (no term overlap with any past thread or doc)');
    return;
  }

  const candidateIndices = candidates.map((c) => c.index);
  const contextDocument = cache.toContextDocument({ indices: candidateIndices });
  const docsDocument = docs.toContextDocument(docCandidates);
  logger.info(
    `[matcher] sending ${candidateIndices.length} thread(s) + ${docCandidates.length} doc page(s) to Claude (top BM25 thread=${candidates[0]?.score.toFixed(2) ?? '-'} doc=${docCandidates[0]?.score.toFixed(2) ?? '-'})`,
  );

  const result = await matcher.findMatches({
    newQuestion: questionText,
    contextDocument,
    docsDocument,
  });

  // Drop any index Claude wasn't shown — e.g. a thread number reported as a doc.
  const shownThreads = new Set(candidateIndices);
  const shownDocs = new Set(docCandidates.map((d) => d.pageIndex));
  const matches = result.matches.filter((m) => shownThreads.has(m.index));
  const docMatches = result.docMatches.filter((m) => shownDocs.has(m.index));
  const { suggestedReply } = result;

  if (matches.length === 0 && docMatches.length === 0) {
    logger.info('[result] no confident matches');
    return;
  }

  logger.info(
    `[result] ${matches.length} thread match(es), ${docMatches.length} doc match(es), top conf=${Math.max(...[...matches, ...docMatches].map((m) => m.confidence))}`,
  );

  const replyText = await formatReply({ suggestedReply, matches, docMatches, cache, docs });

  // Docs-only answers are the new behavior: in shadow mode, record what we
  // would have posted so it can be reviewed before customers see it.
  if (matches.length === 0 && docsMode === 'shadow') {
    logger.info(
      `[docs] shadow: would reply to ${channel}/${threadTs} citing ${docMatches.map((m) => docs.getPage(m.index).title).join('; ')}`,
    );
    await recordShadowReply({ client, logger, channel, threadTs, questionText, docMatches, replyText });
    return;
  }

  const post = await client.chat.postMessage({
    channel,
    thread_ts: threadTs,
    text: replyText,
    unfurl_links: false,
  });

  // Record so we can auto-delete this reply if the user later deletes their
  // question. Non-fatal if the post response somehow lacks a ts.
  if (post?.ts) {
    await botReplies.record(channel, threadTs, post.ts);
  }

  // Add the question we just answered to the cache so future questions can
  // match against it. Non-fatal if the message was deleted between posting
  // and here (message_not_found).
  try {
    const linkRes = await client.chat.getPermalink({
      channel,
      message_ts: cacheUpsert.ts,
    });
    cache.upsert({
      ts: cacheUpsert.ts,
      channelId: cacheUpsert.channelId,
      permalink: linkRes.permalink || '',
      user: cacheUpsert.user,
      text: cacheUpsert.text,
      replyCount: 0,
      replies: [],
    });
  } catch (linkErr) {
    logger.warn(`[cache-upsert] skipped (${linkErr.data?.error || linkErr.message})`);
  }
}

/**
 * Shadow mode: append the docs-only reply we would have posted to
 * .docs-shadow.jsonl, one JSON object per line, for review.
 */
async function recordShadowReply({ client, logger, channel, threadTs, questionText, docMatches, replyText }) {
  let permalink = '';
  try {
    permalink = (await client.chat.getPermalink({ channel, message_ts: threadTs })).permalink || '';
  } catch (_) {
    /* non-fatal — the record still has channel + ts */
  }
  const record = {
    at: new Date().toISOString(),
    channel,
    threadTs,
    permalink,
    question: questionText.slice(0, 1000),
    docs: docMatches.map((m) => {
      const p = docs.getPage(m.index);
      return { title: p.title, url: p.url, asOf: p.asOf, confidence: m.confidence, reason: m.reason };
    }),
    reply: replyText,
  };
  try {
    await appendFile(DOCS_SHADOW_PATH, JSON.stringify(record) + '\n');
  } catch (err) {
    logger.warn(`[docs] could not write ${DOCS_SHADOW_PATH}: ${err.message}`);
  }
}

async function refreshDocs() {
  try {
    await docs.refresh();
  } catch (err) {
    console.error(`[error] docs refresh failed, keeping ${docs.pages.length} cached page(s): ${err.message}`);
  }
}

async function scheduledRefresh() {
  try {
    console.log('[boot] scheduled incremental refresh starting...');
    await cache.buildIncremental();
  } catch (err) {
    console.error('[boot] scheduled refresh failed:', err);
  }
}

// Boot
(async () => {
  await cache.load();

  // Treat a missing cachedHistoryDays (0) as "unknown coverage" — older cache
  // files predate this field, so force one rebuild so we know what we have.
  const coverageGrew = cache.cachedHistoryDays < historyDays;
  // Adding a new channel mid-life: incremental only covers ~7 days, so we
  // need a full rebuild to fill in the new channel's historical threads.
  const channelSetExpanded = cache.channelSetExpanded();
  const stale = Date.now() - cache.lastBuildAt > rebuildIntervalMs;

  if (cache.threads.length === 0) {
    console.log('[boot] no cache on disk, running full rebuild (this may take a few minutes)...');
    await cache.build();
  } else if (coverageGrew) {
    console.log(
      `[boot] HISTORY_DAYS coverage grew (${cache.cachedHistoryDays || 'unknown'} -> ${historyDays}d), running full rebuild...`,
    );
    await cache.build();
  } else if (channelSetExpanded) {
    console.log(
      `[boot] watched channels changed (cached=[${cache.cachedChannelIds.join(',')}], now=[${channelIds.join(',')}]), running full rebuild...`,
    );
    await cache.build();
  } else if (stale) {
    console.log(
      `[boot] cache is older than ${rebuildIntervalDays}d, running incremental refresh...`,
    );
    await cache.buildIncremental();
  } else {
    console.log('[boot] cache is fresh, skipping rebuild');
    // If a channel was REMOVED, prune those threads — no rebuild needed.
    if (cache.hasUnwatchedThreads()) {
      cache.pruneUnwatchedChannels();
      await cache.save();
    }
  }

  // Helpdesk state: load existing seen-tickets, or seed from channel history
  // on first boot so we don't ambush in-flight tickets.
  if (helpdeskState) {
    await helpdeskState.load();
    await helpdeskState.seedFromChannelHistoryIfNeeded(app.client, HELPDESK_CHANNEL_ID);
  }

  // Bot-reply tracker: maps (channel, parentTs) → botReplyTs so the auto-
  // cleanup handler can find our reply when the parent gets deleted.
  await botReplies.load();

  // Weekly (or REBUILD_INTERVAL_DAYS) incremental refresh while the bot runs.
  // Incremental scans only the recent window, so this is cheap on Slack quota
  // and adds no Claude tokens at all (BM25 index is rebuilt locally).
  setInterval(scheduledRefresh, rebuildIntervalMs).unref();
  console.log(
    `[boot] scheduled incremental refresh every ${rebuildIntervalDays} day(s) while running`,
  );

  // SDK docs: serve the on-disk copy immediately, refresh from the site in
  // the background so a slow or unreachable site never delays boot.
  if (docsMode !== 'off') {
    await docs.load();
    refreshDocs();
    setInterval(refreshDocs, docsRefreshMs).unref();
    console.log(`[boot] docs mode=${docsMode}, refreshing from ${DOCS_SITE_URL} every ${DOCS_REFRESH_HOURS}h`);
  } else {
    console.log('[boot] docs disabled (set DOCS_REPLIES=shadow or on to enable)');
  }

  // Second service: weekly SDK changelog. Independent of the matcher — pulls
  // GitHub + Jira data and posts a user-facing summary every Friday at 5pm ET
  // by default. Stays dormant if Jira credentials aren't configured.
  if (JIRA_EMAIL && JIRA_API_TOKEN) {
    const changelogChannel = CHANGELOG_CHANNEL_ID || SUPPORT_CHANNEL_ID;
    const repos = CHANGELOG_REPOS
      ? CHANGELOG_REPOS.split(',').map((s) => s.trim()).filter(Boolean)
      : undefined;
    scheduleWeeklyChangelog({
      fireDay: CHANGELOG_FIRE_DAY,
      fireHour: parseInt(CHANGELOG_FIRE_HOUR, 10),
      timezone: CHANGELOG_TIMEZONE,
      log: console,
      // The scheduler passes { since: lastFireDate } on each fire so that
      // a missed Friday automatically gets bundled into the next post —
      // no manual intervention needed if the bot was down at fire time.
      run: ({ since } = {}) =>
        runWeeklyChangelog({
          slackClient: app.client,
          channelId: changelogChannel,
          org: GITHUB_ORG,
          repos,
          jiraEmail: JIRA_EMAIL,
          jiraApiToken: JIRA_API_TOKEN,
          jiraBaseUrl: JIRA_BASE_URL,
          daysBack: parseInt(CHANGELOG_DAYS_BACK, 10),
          since,
          confluenceSpaceKey: CONFLUENCE_SPACE_KEY,
          confluencePageTitle: CONFLUENCE_PAGE_TITLE,
          confluenceParentPageId: CONFLUENCE_PARENT_PAGE_ID,
          log: console,
        }),
    });
  } else {
    console.log(
      '[boot] weekly changelog disabled (set JIRA_EMAIL + JIRA_API_TOKEN to enable)',
    );
  }

  if (useSocket) {
    await app.start();
    console.log('⚡ Bot running in Socket Mode');
  } else {
    await app.start(parseInt(PORT, 10));
    console.log(`⚡ Bot running on HTTP port ${PORT}`);
  }
})().catch((err) => {
  console.error('[fatal]', err);
  process.exit(1);
});
