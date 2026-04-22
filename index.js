import 'dotenv/config';
import bolt from '@slack/bolt';
const { App } = bolt;
import { ThreadCache } from './thread-cache.js';
import { SimilarityMatcher } from './matcher.js';

const {
  SLACK_BOT_TOKEN,
  SLACK_APP_TOKEN,
  SLACK_SIGNING_SECRET,
  ANTHROPIC_API_KEY,
  SUPPORT_CHANNEL_ID,
  HISTORY_DAYS = '90',
  CONFIDENCE_THRESHOLD = '0.55',
  USE_SOCKET_MODE = 'true',
  PORT = '3000',
} = process.env;

// Fail fast if anything's missing — these errors are way easier to debug at startup.
for (const [k, v] of Object.entries({
  SLACK_BOT_TOKEN,
  ANTHROPIC_API_KEY,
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
});

const cache = new ThreadCache({
  slackClient: app.client,
  channelId: SUPPORT_CHANNEL_ID,
  historyDays: parseInt(HISTORY_DAYS, 10),
});

const matcher = new SimilarityMatcher({
  apiKey: ANTHROPIC_API_KEY,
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
  // Channel filter — only the channel we care about
  if (message.channel !== SUPPORT_CHANNEL_ID) return;

  // Skip thread replies — only act on top-level questions
  if (message.thread_ts && message.thread_ts !== message.ts) return;

  // Skip bot messages (including our own) and edits/joins/etc.
  if (message.subtype || message.bot_id) return;

  // Dedupe: Slack can deliver the same event twice if we don't ack fast enough
  if (handledMessages.has(message.ts)) return;
  handledMessages.add(message.ts);

  // Skip really short messages (likely "hi", "anyone here?", etc.)
  const text = (message.text || '').trim();
  if (text.length < 20) {
    logger.info(`[skip] message too short: "${text}"`);
    return;
  }

  logger.info(`[new] ${message.ts}: ${text.slice(0, 80)}...`);

  try {
    const contextDocument = cache.toContextDocument();
    if (!contextDocument) {
      logger.warn('[skip] empty cache — nothing to match against yet');
      return;
    }

    const { matches, suggestedReply } = await matcher.findMatches({
      newQuestion: text,
      contextDocument,
    });

    if (matches.length === 0) {
      logger.info('[result] no confident matches');
      return;
    }

    logger.info(`[result] ${matches.length} match(es), top conf=${matches[0].confidence}`);

    // Build the threaded reply with citations
    const replyText = formatReply({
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

    // Add the new question to the cache so future questions can match against it too
    cache.upsert({
      ts: message.ts,
      permalink: (await client.chat.getPermalink({
        channel: message.channel,
        message_ts: message.ts,
      })).permalink || '',
      user: message.user,
      text,
      replyCount: 0,
      replies: [],
    });
  } catch (err) {
    logger.error('[error] handler failed:', err);
  }
});

function formatReply({ suggestedReply, matches, cache }) {
  const lines = [];
  lines.push("👋 I found some past threads that look related:");
  lines.push('');

  for (const m of matches.slice(0, 3)) {
    const t = cache.getByIndex(m.index);
    if (!t) continue;
    const link = t.permalink || `(thread ts=${t.ts})`;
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

// Boot
(async () => {
  await cache.load();

  // If cache is missing or older than 24h, rebuild on startup
  const stale = Date.now() - cache.lastBuildAt > 24 * 60 * 60 * 1000;
  if (cache.threads.length === 0 || stale) {
    console.log('[boot] building thread cache (this may take a few minutes for large channels)...');
    await cache.build();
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
