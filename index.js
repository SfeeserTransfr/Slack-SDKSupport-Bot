import 'dotenv/config';
import bolt from '@slack/bolt';
const { App, LogLevel } = bolt;
import { ThreadCache } from './thread-cache.js';
import { SimilarityMatcher } from './matcher.js';
import { runWeeklyChangelog, scheduleWeeklyChangelog } from './weekly-changelog.js';

const {
  SLACK_BOT_TOKEN,
  SLACK_APP_TOKEN,
  SLACK_SIGNING_SECRET,
  SUPPORT_CHANNEL_ID,
  HISTORY_DAYS = '360',
  CONFIDENCE_THRESHOLD = '0.55',
  MAX_MATCHER_CANDIDATES = '50',
  REBUILD_INTERVAL_DAYS = '7',
  USE_SOCKET_MODE = 'true',
  PORT = '3000',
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

const cache = new ThreadCache({
  slackClient: app.client,
  channelId: SUPPORT_CHANNEL_ID,
  historyDays,
});

const matcher = new SimilarityMatcher({
  threshold: parseFloat(CONFIDENCE_THRESHOLD),
});

// Track which messages we've already responded to, in memory.
// (For multi-instance deploys, swap this for Redis or a DB.)
const handledMessages = new Set();

/**
 * Listen for new top-level messages in the support channel.
 * We deliberately ignore: replies (thread_ts ≠ ts), bot messages, edits, joins.
 */
app.message(async ({ message, client, logger }) => {
  logger.info(
    `[event] channel=${message.channel} ts=${message.ts} thread_ts=${message.thread_ts || '-'} subtype=${message.subtype || '-'} bot_id=${message.bot_id || '-'} text="${(message.text || '').slice(0, 60)}"`,
  );

  if (message.channel !== SUPPORT_CHANNEL_ID) {
    logger.info(`[skip] wrong channel (got ${message.channel}, want ${SUPPORT_CHANNEL_ID})`);
    return;
  }

  if (message.thread_ts && message.thread_ts !== message.ts) {
    logger.info('[skip] thread reply, not top-level');
    return;
  }

  if (message.subtype || message.bot_id) {
    logger.info(`[skip] subtype=${message.subtype} bot_id=${message.bot_id}`);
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
    if (cache.threads.length === 0) {
      logger.warn('[skip] empty cache — nothing to match against yet');
      return;
    }

    // Cheap lexical pre-filter: pick the top-N candidates by BM25 so we only
    // ship a small slice of channel history to Claude. Saves tokens, keeps
    // latency stable as the cache grows.
    const candidates = cache.searchByTerms(text, maxCandidates);
    if (candidates.length === 0) {
      logger.info('[result] no lexical candidates (no term overlap with any past thread)');
      return;
    }

    const candidateIndices = candidates.map((c) => c.index);
    const contextDocument = cache.toContextDocument({ indices: candidateIndices });
    logger.info(
      `[matcher] sending ${candidateIndices.length} candidate(s) to Claude (top BM25 score=${candidates[0].score.toFixed(2)})`,
    );

    const { matches, suggestedReply } = await matcher.findMatches({
      newQuestion: text,
      contextDocument,
    });

    if (matches.length === 0) {
      logger.info('[result] no confident matches');
      return;
    }

    logger.info(`[result] ${matches.length} match(es), top conf=${matches[0].confidence}`);

    // Build the threaded reply with citations. Resolves any missing permalinks
    // lazily — the bulk cache build skips them to avoid Slack rate limits.
    const replyText = await formatReply({
      suggestedReply,
      matches,
      cache,
    });

    await client.chat.postMessage({
      channel: message.channel,
      thread_ts: message.ts,
      text: replyText,
      unfurl_links: false,
    });

    // Add the new question to the cache so future questions can match against it too.
    // Non-fatal if the message was deleted between posting and here (message_not_found).
    try {
      const linkRes = await client.chat.getPermalink({
        channel: message.channel,
        message_ts: message.ts,
      });
      cache.upsert({
        ts: message.ts,
        permalink: linkRes.permalink || '',
        user: message.user,
        text,
        replyCount: 0,
        replies: [],
      });
    } catch (linkErr) {
      logger.warn(`[cache-upsert] skipped (${linkErr.data?.error || linkErr.message})`);
    }
  } catch (err) {
    logger.error('[error] handler failed:', err);
  }
});

async function formatReply({ suggestedReply, matches, cache }) {
  const lines = [];
  lines.push("👋 I found some past threads that look related:");
  lines.push('');

  for (const m of matches.slice(0, 3)) {
    const t = cache.getByIndex(m.index);
    if (!t) continue;
    const permalink = await cache.getPermalink(m.index);
    const link = permalink || `(thread ts=${t.ts})`;
    const snippet = t.text.replace(/\s+/g, ' ').slice(0, 120);
    const conf = Math.round(m.confidence * 100);
    lines.push(`• <${link}|Past thread> (${conf}% match) — ${m.reason}`);
    lines.push(`  > _${snippet}${t.text.length > 120 ? '…' : ''}_`);
  }

  if (suggestedReply) {
    lines.push('');
    lines.push('*Possible solution based on those threads:*');
    lines.push(suggestedReply);
  }

  lines.push('');
  lines.push("_I'm a bot — verify before relying on this. React with 👎 if this wasn't helpful._");

  return lines.join('\n');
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
  const stale = Date.now() - cache.lastBuildAt > rebuildIntervalMs;

  if (cache.threads.length === 0) {
    console.log('[boot] no cache on disk, running full rebuild (this may take a few minutes)...');
    await cache.build();
  } else if (coverageGrew) {
    console.log(
      `[boot] HISTORY_DAYS coverage grew (${cache.cachedHistoryDays || 'unknown'} -> ${historyDays}d), running full rebuild...`,
    );
    await cache.build();
  } else if (stale) {
    console.log(
      `[boot] cache is older than ${rebuildIntervalDays}d, running incremental refresh...`,
    );
    await cache.buildIncremental();
  } else {
    console.log('[boot] cache is fresh, skipping rebuild');
  }

  // Weekly (or REBUILD_INTERVAL_DAYS) incremental refresh while the bot runs.
  // Incremental scans only the recent window, so this is cheap on Slack quota
  // and adds no Claude tokens at all (BM25 index is rebuilt locally).
  setInterval(scheduledRefresh, rebuildIntervalMs).unref();
  console.log(
    `[boot] scheduled incremental refresh every ${rebuildIntervalDays} day(s) while running`,
  );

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
      run: () =>
        runWeeklyChangelog({
          slackClient: app.client,
          channelId: changelogChannel,
          org: GITHUB_ORG,
          repos,
          jiraEmail: JIRA_EMAIL,
          jiraApiToken: JIRA_API_TOKEN,
          jiraBaseUrl: JIRA_BASE_URL,
          daysBack: parseInt(CHANGELOG_DAYS_BACK, 10),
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
