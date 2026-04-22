import { WebClient } from '@slack/web-api';
import fs from 'fs/promises';
import path from 'path';

const CACHE_PATH = path.join(process.cwd(), '.thread-cache.json');

/**
 * A "thread" here = the parent message + its replies, flattened into a searchable record.
 * We keep these in memory (and on disk) so we can ship them to Claude on each new question
 * without re-hitting Slack every time.
 */
export class ThreadCache {
  constructor({ slackClient, channelId, historyDays = 90 }) {
    this.slack = slackClient;
    this.channelId = channelId;
    this.historyDays = historyDays;
    this.threads = []; // { ts, permalink, user, text, replies: [...], replyCount }
    this.lastBuildAt = 0;
  }

  async load() {
    try {
      const raw = await fs.readFile(CACHE_PATH, 'utf-8');
      const data = JSON.parse(raw);
      this.threads = data.threads || [];
      this.lastBuildAt = data.lastBuildAt || 0;
      console.log(`[cache] loaded ${this.threads.length} threads from disk (built ${new Date(this.lastBuildAt).toISOString()})`);
    } catch (err) {
      console.log('[cache] no existing cache, will build fresh');
    }
  }

  async save() {
    await fs.writeFile(
      CACHE_PATH,
      JSON.stringify({ threads: this.threads, lastBuildAt: this.lastBuildAt }, null, 2),
    );
  }

  /**
   * Full rebuild — call this on startup or once a day via cron.
   * For very large channels (10k+ messages) you'd want incremental updates instead.
   */
  async build() {
    console.log(`[cache] building from channel ${this.channelId}, last ${this.historyDays} days...`);
    const oldest = Math.floor(Date.now() / 1000) - this.historyDays * 86400;

    // 1. Page through channel history to find every parent message
    const parents = [];
    let cursor;
    do {
      const res = await this.slack.conversations.history({
        channel: this.channelId,
        oldest: String(oldest),
        limit: 200,
        cursor,
      });
      for (const msg of res.messages || []) {
        // We only care about top-level human messages — skip joins, bot pings, etc.
        if (msg.subtype && msg.subtype !== 'thread_broadcast') continue;
        if (msg.thread_ts && msg.thread_ts !== msg.ts) continue; // it's a reply, not a parent
        parents.push(msg);
      }
      cursor = res.response_metadata?.next_cursor;
    } while (cursor);

    console.log(`[cache] found ${parents.length} parent messages, fetching replies...`);

    // 2. For each parent, pull replies (only if there are any)
    const threads = [];
    for (let i = 0; i < parents.length; i++) {
      const parent = parents[i];
      let replies = [];
      if ((parent.reply_count || 0) > 0) {
        try {
          const res = await this.slack.conversations.replies({
            channel: this.channelId,
            ts: parent.ts,
            limit: 100,
          });
          replies = (res.messages || []).slice(1); // first item is the parent itself
        } catch (err) {
          console.warn(`[cache] could not fetch replies for ${parent.ts}: ${err.message}`);
        }
      }

      // Get a permalink so the bot can cite it in Slack
      let permalink = '';
      try {
        const linkRes = await this.slack.chat.getPermalink({
          channel: this.channelId,
          message_ts: parent.ts,
        });
        permalink = linkRes.permalink || '';
      } catch (_) { /* non-fatal */ }

      threads.push({
        ts: parent.ts,
        permalink,
        user: parent.user || 'unknown',
        text: parent.text || '',
        replyCount: parent.reply_count || 0,
        replies: replies.map((r) => ({
          user: r.user || r.bot_id || 'unknown',
          text: r.text || '',
          ts: r.ts,
        })),
      });

      // Be polite to the Slack API. Tier 3 limit ≈ 50/min — sleep a bit between calls.
      if (i % 10 === 9) await sleep(1200);
    }

    this.threads = threads;
    this.lastBuildAt = Date.now();
    await this.save();
    console.log(`[cache] done. ${threads.length} threads cached.`);
  }

  /**
   * Add a new thread or update an existing one (called when bot sees a new message).
   * Keeps the cache warm without a full rebuild.
   */
  upsert(thread) {
    const idx = this.threads.findIndex((t) => t.ts === thread.ts);
    if (idx >= 0) this.threads[idx] = thread;
    else this.threads.unshift(thread);
  }

  /**
   * Build a compact, Claude-friendly text dump of all threads.
   * Each thread gets an [INDEX] tag so the model can cite them by number.
   */
  toContextDocument({ maxThreadChars = 1200 } = {}) {
    return this.threads
      .map((t, i) => {
        const replies = t.replies
          .map((r) => `  reply: ${truncate(r.text, 300)}`)
          .join('\n');
        const block = `[${i}] ts=${t.ts}\nQUESTION: ${truncate(t.text, 600)}\n${replies}`;
        return truncate(block, maxThreadChars);
      })
      .join('\n\n---\n\n');
  }

  getByIndex(i) {
    return this.threads[i];
  }
}

function truncate(s, n) {
  if (!s) return '';
  return s.length > n ? s.slice(0, n) + '…' : s;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
