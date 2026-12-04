import { WebClient } from '@slack/web-api';
import fs from 'fs/promises';
import path from 'path';
import { Bm25Index } from './bm25.js';

const CACHE_PATH = path.join(process.cwd(), '.thread-cache.json');

/**
 * A "thread" here = the parent message + its replies, flattened into a searchable record.
 * We keep these in memory (and on disk) so we can ship them to Claude on each new question
 * without re-hitting Slack every time.
 *
 * Multi-channel: the cache spans every channel in `channelIds`. Each thread is
 * stamped with its source `channelId` so we can render channel labels in the
 * matcher's context document and resolve permalinks against the right channel.
 */
export class ThreadCache {
  constructor({ slackClient, channelIds, historyDays = 90, channelLabels = {} }) {
    if (!Array.isArray(channelIds) || channelIds.length === 0) {
      throw new Error('ThreadCache requires a non-empty channelIds array');
    }
    this.slack = slackClient;
    this.channelIds = [...channelIds];
    this.channelLabels = channelLabels; // { [channelId]: label }
    this.historyDays = historyDays;
    this.threads = []; // { ts, channelId, permalink, user, text, replies: [...], replyCount }
    this.lastBuildAt = 0;
    this.cachedHistoryDays = 0; // historyDays the persisted cache was built with
    this.cachedChannelIds = []; // channelIds the persisted cache was built with
    this._invalidateSearchIndex();
  }

  async load() {
    try {
      const raw = await fs.readFile(CACHE_PATH, 'utf-8');
      const data = JSON.parse(raw);
      this.threads = data.threads || [];
      this.lastBuildAt = data.lastBuildAt || 0;
      this.cachedHistoryDays = data.historyDays || 0;
      this.cachedChannelIds = Array.isArray(data.channelIds) ? data.channelIds : [];
      console.log(
        `[cache] loaded ${this.threads.length} threads from disk (built ${new Date(this.lastBuildAt).toISOString()}, coverage=${this.cachedHistoryDays}d, channels=${this.cachedChannelIds.length || '?'})`,
      );
    } catch (err) {
      console.log('[cache] no existing cache, will build fresh');
    }
  }

  async save() {
    await fs.writeFile(
      CACHE_PATH,
      JSON.stringify(
        {
          threads: this.threads,
          lastBuildAt: this.lastBuildAt,
          historyDays: this.historyDays,
          channelIds: this.channelIds,
        },
        null,
        2,
      ),
    );
    this.cachedHistoryDays = this.historyDays;
    this.cachedChannelIds = [...this.channelIds];
  }

  /**
   * True when the persisted cache's channel set is missing any of our
   * configured channels. Used by boot to decide between incremental and
   * full rebuild — adding a channel needs a full rebuild because the
   * incremental window only covers ~7 days.
   */
  channelSetExpanded() {
    const cached = new Set(this.cachedChannelIds);
    return this.channelIds.some((id) => !cached.has(id));
  }

  /**
   * True when the persisted cache contains threads from channels we're no
   * longer watching. Boot prunes those — see pruneUnwatchedChannels().
   */
  hasUnwatchedThreads() {
    const watching = new Set(this.channelIds);
    return this.threads.some((t) => !t.channelId || !watching.has(t.channelId));
  }

  pruneUnwatchedChannels() {
    const watching = new Set(this.channelIds);
    const before = this.threads.length;
    this.threads = this.threads.filter((t) => t.channelId && watching.has(t.channelId));
    const dropped = before - this.threads.length;
    if (dropped > 0) {
      console.log(`[cache] pruned ${dropped} thread(s) from unwatched channels`);
      this._invalidateSearchIndex();
    }
    return dropped;
  }

  /**
   * Full rebuild — call this on first boot or when historyDays grows.
   * For routine refreshes use buildIncremental() instead.
   *
   * We deliberately skip permalink fetching here — that's a separate Slack call
   * per thread and would double our API usage on a build that's already fighting
   * Tier 3 rate limits. Permalinks are fetched lazily in `getPermalink()` only
   * for the (1-3) threads we actually cite per matched question.
   */
  async build() {
    console.log(
      `[cache] building from ${this.channelIds.length} channel(s), last ${this.historyDays} days...`,
    );
    const oldest = Math.floor(Date.now() / 1000) - this.historyDays * 86400;

    const threads = [];
    let lastProgressLog = Date.now();

    for (const channelId of this.channelIds) {
      const label = this.channelLabels[channelId] || channelId;
      console.log(`[cache] fetching parents from ${label} (${channelId})...`);
      const parents = await this._fetchParents(channelId, oldest);
      console.log(`[cache]   found ${parents.length} parent messages`);

      for (let i = 0; i < parents.length; i++) {
        const t = await this._materializeThread(parents[i], channelId, { skipPermalink: true });
        if (t) threads.push(t);
        // Periodic progress so a multi-minute build doesn't look hung.
        if (Date.now() - lastProgressLog > 30000) {
          console.log(
            `[cache]   progress: ${i + 1}/${parents.length} threads in ${label}, ${threads.length} total cached so far...`,
          );
          lastProgressLog = Date.now();
        }
      }
    }

    this.threads = threads;
    this.lastBuildAt = Date.now();
    this._invalidateSearchIndex();
    await this.save();
    console.log(`[cache] done. ${threads.length} threads cached across ${this.channelIds.length} channel(s).`);
  }

  /**
   * Cheap refresh: pull only the last (lookback) days of channel activity and merge.
   * Picks up new threads, refreshes replies on recently-active threads, and trims
   * out anything that's now older than historyDays.
   *
   * Costs ~1 Slack request per parent in the lookback window — for a weekly run
   * on a busy channel, expect a few dozen API calls, not a few hundred.
   */
  async buildIncremental({ minLookbackDays = 8 } = {}) {
    const minLookbackSec = minLookbackDays * 86400;
    const sinceLastSec = this.lastBuildAt
      ? (Date.now() - this.lastBuildAt) / 1000 + 86400 // +1d safety buffer
      : Infinity;
    const lookbackSec = Math.max(minLookbackSec, Math.min(sinceLastSec, this.historyDays * 86400));
    const oldest = Math.floor(Date.now() / 1000) - lookbackSec;

    console.log(
      `[cache] incremental refresh across ${this.channelIds.length} channel(s), scanning since ${new Date(oldest * 1000).toISOString()}...`,
    );

    let added = 0;
    let updated = 0;

    for (const channelId of this.channelIds) {
      const label = this.channelLabels[channelId] || channelId;
      const parents = await this._fetchParents(channelId, oldest);
      console.log(`[cache] ${label}: ${parents.length} parents in window`);

      for (let i = 0; i < parents.length; i++) {
        const parent = parents[i];
        const existed = this.threads.some((t) => t.ts === parent.ts && t.channelId === channelId);
        // Incremental builds are small (~dozens of threads), so it's fine to
        // fetch permalinks here — but reuse from cache if we already have one.
        const t = await this._materializeThread(parent, channelId, {
          reusePermalinkFromCache: true,
        });
        if (t) {
          this.upsert(t);
          if (existed) updated++;
          else added++;
        }
      }
    }

    // Trim to rolling window
    const cutoff = Math.floor(Date.now() / 1000) - this.historyDays * 86400;
    const before = this.threads.length;
    this.threads = this.threads.filter((t) => parseFloat(t.ts) >= cutoff);
    const dropped = before - this.threads.length;

    this.lastBuildAt = Date.now();
    this._invalidateSearchIndex();
    await this.save();
    console.log(
      `[cache] incremental done. +${added} new, ~${updated} refreshed, -${dropped} aged-out, ${this.threads.length} total.`,
    );
  }

  /**
   * Add a new thread or update an existing one (called when bot sees a new message).
   * Keeps the cache warm without a full rebuild. Identity is (ts, channelId)
   * so the same ts in two different channels stays distinct.
   */
  upsert(thread) {
    if (!thread.channelId) {
      throw new Error(`upsert: thread missing channelId (ts=${thread.ts})`);
    }
    const idx = this.threads.findIndex(
      (t) => t.ts === thread.ts && t.channelId === thread.channelId,
    );
    if (idx >= 0) this.threads[idx] = thread;
    else this.threads.unshift(thread);
    this._invalidateSearchIndex();
  }

  /**
   * BM25 lexical pre-filter. Returns the top `limit` threads by relevance to
   * the query, each as { index, score }. Pure JS, ~5ms for 500 threads.
   *
   * Why this exists: sending all 500 threads to Claude on every question would
   * burn ~150K tokens per call. Pre-filtering down to ~50 candidates keeps the
   * Claude payload at ~15K tokens while still surfacing anything genuinely
   * similar — BM25 is high-recall on technical/keyword-heavy text.
   */
  searchByTerms(query, limit = 50) {
    if (!this._index || this._index.size !== this.threads.length) {
      this._index = new Bm25Index(
        this.threads.map((t) => [t.text, ...t.replies.map((r) => r.text)].join(' ')),
      );
    }
    return this._index.search(query, limit);
  }

  /**
   * Render a Claude-friendly text dump. If `indices` is supplied, only those
   * threads are included — but they keep their original [N] tags so the
   * matcher's response references stay valid against this.threads.
   *
   * Each block is annotated with its source channel label (when configured)
   * so the matcher can weigh, e.g., "this came from the helpdesk mirror" vs.
   * "this came from the live SDK channel" appropriately.
   */
  toContextDocument({ maxThreadChars = 1200, indices = null } = {}) {
    const list = indices
      ? indices.map((i) => ({ thread: this.threads[i], origIndex: i })).filter((x) => x.thread)
      : this.threads.map((thread, i) => ({ thread, origIndex: i }));

    return list
      .map(({ thread: t, origIndex }) => {
        const label = (t.channelId && this.channelLabels[t.channelId]) || t.channelId || '';
        const sourceTag = label ? ` source=${label}` : '';
        const replies = t.replies
          .map((r) => `  reply: ${truncate(r.text, 300)}`)
          .join('\n');
        // Real dates, not raw ts: the matcher weighs recency when sources disagree.
        const asked = isoDate(parseFloat(t.ts) * 1000);
        const lastReply = isoDate(threadLastActivityMs(t));
        const dates = lastReply !== asked ? `date=${asked} last_reply=${lastReply}` : `date=${asked}`;
        const block = `[${origIndex}] ${dates}${sourceTag}\nQUESTION: ${truncate(t.text, 600)}\n${replies}`;
        return truncate(block, maxThreadChars);
      })
      .join('\n\n---\n\n');
  }

  getByIndex(i) {
    return this.threads[i];
  }

  // ---- internals ----

  async _fetchParents(channelId, oldestSec) {
    const parents = [];
    let cursor;
    do {
      const res = await this.slack.conversations.history({
        channel: channelId,
        oldest: String(oldestSec),
        limit: 200,
        cursor,
      });
      for (const msg of res.messages || []) {
        if (msg.subtype && msg.subtype !== 'thread_broadcast') continue;
        if (msg.thread_ts && msg.thread_ts !== msg.ts) continue;
        parents.push(msg);
      }
      cursor = res.response_metadata?.next_cursor;
    } while (cursor);
    return parents;
  }

  async _materializeThread(
    parent,
    channelId,
    { reusePermalinkFromCache = false, skipPermalink = false } = {},
  ) {
    let replies = [];
    let madeApiCall = false;
    if ((parent.reply_count || 0) > 0) {
      try {
        const res = await this.slack.conversations.replies({
          channel: channelId,
          ts: parent.ts,
          limit: 100,
        });
        replies = (res.messages || []).slice(1);
        madeApiCall = true;
      } catch (err) {
        console.warn(`[cache] could not fetch replies for ${parent.ts}: ${err.message}`);
      }
    }

    let permalink = '';
    if (reusePermalinkFromCache) {
      const existing = this.threads.find((t) => t.ts === parent.ts && t.channelId === channelId);
      if (existing?.permalink) permalink = existing.permalink;
    }
    if (!permalink && !skipPermalink) {
      try {
        const linkRes = await this.slack.chat.getPermalink({
          channel: channelId,
          message_ts: parent.ts,
        });
        permalink = linkRes.permalink || '';
        madeApiCall = true;
      } catch (_) {
        /* non-fatal */
      }
    }

    // Throttle ONLY when we actually hit Slack — Tier 3 endpoints cap at ~50/min,
    // but reply_count=0 threads (common in the helpdesk channel) make zero calls
    // and don't need the sleep. The original always-sleep made full builds 10x
    // longer than necessary on channels dominated by reply-less messages.
    if (madeApiCall) await sleep(1200);

    return {
      ts: parent.ts,
      channelId,
      permalink,
      user: parent.user || 'unknown',
      text: parent.text || '',
      replyCount: parent.reply_count || 0,
      replies: replies.map((r) => ({
        user: r.user || r.bot_id || 'unknown',
        text: r.text || '',
        ts: r.ts,
      })),
    };
  }

  /**
   * Lazy permalink resolver — call right before citing a thread in a Slack reply.
   * Caches into the in-memory thread record so repeat citations are free.
   * Persists to disk only after the next save() (incremental refresh, etc.).
   */
  async getPermalink(threadIndex) {
    const t = this.threads[threadIndex];
    if (!t) return '';
    if (t.permalink) return t.permalink;
    if (!t.channelId) {
      console.warn(`[cache] cannot resolve permalink — thread ${t.ts} has no channelId`);
      return '';
    }
    try {
      const linkRes = await this.slack.chat.getPermalink({
        channel: t.channelId,
        message_ts: t.ts,
      });
      t.permalink = linkRes.permalink || '';
      return t.permalink;
    } catch (err) {
      console.warn(`[cache] lazy permalink fetch failed for ${t.ts}: ${err.message}`);
      return '';
    }
  }

  _invalidateSearchIndex() {
    this._index = null;
  }
}

/** Latest activity on a thread (last reply, else the parent), in ms. */
export function threadLastActivityMs(t) {
  const last = t.replies?.length ? t.replies[t.replies.length - 1].ts : null;
  return parseFloat(last || t.ts) * 1000;
}

function isoDate(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

function truncate(s, n) {
  if (!s) return '';
  return s.length > n ? s.slice(0, n) + '…' : s;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
