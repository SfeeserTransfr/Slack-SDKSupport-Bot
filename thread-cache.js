import { WebClient } from '@slack/web-api';
import fs from 'fs/promises';
import path from 'path';

const CACHE_PATH = path.join(process.cwd(), '.thread-cache.json');

// Tiny stopword list — we keep it minimal because BM25's IDF naturally
// down-weights common terms. Stripping too many words would erode signal
// from technical questions (e.g. "do I", "can I", "should X").
const STOPWORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'but', 'to', 'of', 'in', 'on', 'at', 'for',
  'with', 'by', 'is', 'are', 'was', 'were', 'be', 'been', 'being', 'have',
  'has', 'had', 'this', 'that', 'these', 'those', 'as', 'from', 'it', 'its',
  'my', 'your', 'our', 'their', 'so', 'just', 'also', 'too', 'than', 'then',
]);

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
    this.cachedHistoryDays = 0; // historyDays the persisted cache was built with
    this._invalidateSearchIndex();
  }

  async load() {
    try {
      const raw = await fs.readFile(CACHE_PATH, 'utf-8');
      const data = JSON.parse(raw);
      this.threads = data.threads || [];
      this.lastBuildAt = data.lastBuildAt || 0;
      this.cachedHistoryDays = data.historyDays || 0;
      console.log(
        `[cache] loaded ${this.threads.length} threads from disk (built ${new Date(this.lastBuildAt).toISOString()}, coverage=${this.cachedHistoryDays}d)`,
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
        },
        null,
        2,
      ),
    );
    this.cachedHistoryDays = this.historyDays;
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
    console.log(`[cache] building from channel ${this.channelId}, last ${this.historyDays} days...`);
    const oldest = Math.floor(Date.now() / 1000) - this.historyDays * 86400;
    const parents = await this._fetchParents(oldest);
    console.log(`[cache] found ${parents.length} parent messages, fetching replies...`);

    const threads = [];
    let lastProgressLog = Date.now();
    for (let i = 0; i < parents.length; i++) {
      const t = await this._materializeThread(parents[i], { skipPermalink: true });
      if (t) threads.push(t);
      // Throttle: sleep 1.2s between every thread to stay under Tier 3 (50/min).
      // Bursting and relying on the SDK's retry-after walls is much slower in practice.
      await sleep(1200);
      // Periodic progress so a multi-minute build doesn't look hung.
      if (Date.now() - lastProgressLog > 30000) {
        console.log(`[cache]   progress: ${i + 1}/${parents.length} threads...`);
        lastProgressLog = Date.now();
      }
    }

    this.threads = threads;
    this.lastBuildAt = Date.now();
    this._invalidateSearchIndex();
    await this.save();
    console.log(`[cache] done. ${threads.length} threads cached.`);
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
      `[cache] incremental refresh, scanning since ${new Date(oldest * 1000).toISOString()}...`,
    );

    const parents = await this._fetchParents(oldest);
    console.log(`[cache] ${parents.length} parents in window, fetching replies...`);

    let added = 0;
    let updated = 0;
    for (let i = 0; i < parents.length; i++) {
      const parent = parents[i];
      const existed = this.threads.some((t) => t.ts === parent.ts);
      // Incremental builds are small (~dozens of threads), so it's fine to
      // fetch permalinks here — but reuse from cache if we already have one.
      const t = await this._materializeThread(parent, { reusePermalinkFromCache: true });
      if (t) {
        this.upsert(t);
        if (existed) updated++;
        else added++;
      }
      await sleep(1200);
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
   * Keeps the cache warm without a full rebuild.
   */
  upsert(thread) {
    const idx = this.threads.findIndex((t) => t.ts === thread.ts);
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
    if (!this._docTfs || this._docTfs.length !== this.threads.length) {
      this._buildSearchIndex();
    }
    if (this._N === 0) return [];

    const k1 = 1.5;
    const b = 0.75;
    const queryTokens = [...new Set(tokenize(query))];
    if (queryTokens.length === 0) return [];

    const scored = [];
    for (let i = 0; i < this._docTfs.length; i++) {
      const tf = this._docTfs[i];
      const dl = this._docLens[i];
      let score = 0;
      for (const q of queryTokens) {
        const f = tf.get(q) || 0;
        if (f === 0) continue;
        const df = this._df.get(q) || 0;
        const idf = Math.log(1 + (this._N - df + 0.5) / (df + 0.5));
        const num = f * (k1 + 1);
        const denom = f + k1 * (1 - b + (b * dl) / (this._avgDl || 1));
        score += idf * (num / denom);
      }
      if (score > 0) scored.push({ index: i, score });
    }

    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, limit);
  }

  /**
   * Render a Claude-friendly text dump. If `indices` is supplied, only those
   * threads are included — but they keep their original [N] tags so the
   * matcher's response references stay valid against this.threads.
   */
  toContextDocument({ maxThreadChars = 1200, indices = null } = {}) {
    const list = indices
      ? indices.map((i) => ({ thread: this.threads[i], origIndex: i })).filter((x) => x.thread)
      : this.threads.map((thread, i) => ({ thread, origIndex: i }));

    return list
      .map(({ thread: t, origIndex }) => {
        const replies = t.replies
          .map((r) => `  reply: ${truncate(r.text, 300)}`)
          .join('\n');
        const block = `[${origIndex}] ts=${t.ts}\nQUESTION: ${truncate(t.text, 600)}\n${replies}`;
        return truncate(block, maxThreadChars);
      })
      .join('\n\n---\n\n');
  }

  getByIndex(i) {
    return this.threads[i];
  }

  // ---- internals ----

  async _fetchParents(oldestSec) {
    const parents = [];
    let cursor;
    do {
      const res = await this.slack.conversations.history({
        channel: this.channelId,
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

  async _materializeThread(parent, { reusePermalinkFromCache = false, skipPermalink = false } = {}) {
    let replies = [];
    if ((parent.reply_count || 0) > 0) {
      try {
        const res = await this.slack.conversations.replies({
          channel: this.channelId,
          ts: parent.ts,
          limit: 100,
        });
        replies = (res.messages || []).slice(1);
      } catch (err) {
        console.warn(`[cache] could not fetch replies for ${parent.ts}: ${err.message}`);
      }
    }

    let permalink = '';
    if (reusePermalinkFromCache) {
      const existing = this.threads.find((t) => t.ts === parent.ts);
      if (existing?.permalink) permalink = existing.permalink;
    }
    if (!permalink && !skipPermalink) {
      try {
        const linkRes = await this.slack.chat.getPermalink({
          channel: this.channelId,
          message_ts: parent.ts,
        });
        permalink = linkRes.permalink || '';
      } catch (_) {
        /* non-fatal */
      }
    }

    return {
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
    try {
      const linkRes = await this.slack.chat.getPermalink({
        channel: this.channelId,
        message_ts: t.ts,
      });
      t.permalink = linkRes.permalink || '';
      return t.permalink;
    } catch (err) {
      console.warn(`[cache] lazy permalink fetch failed for ${t.ts}: ${err.message}`);
      return '';
    }
  }

  _buildSearchIndex() {
    this._docTfs = [];
    this._docLens = [];
    this._df = new Map();

    for (const t of this.threads) {
      const text = [t.text, ...t.replies.map((r) => r.text)].join(' ');
      const tokens = tokenize(text);
      const tf = new Map();
      for (const tok of tokens) tf.set(tok, (tf.get(tok) || 0) + 1);
      this._docTfs.push(tf);
      this._docLens.push(tokens.length);
      for (const tok of tf.keys()) {
        this._df.set(tok, (this._df.get(tok) || 0) + 1);
      }
    }

    this._N = this.threads.length;
    this._avgDl = this._N
      ? this._docLens.reduce((a, b) => a + b, 0) / this._N
      : 0;
  }

  _invalidateSearchIndex() {
    this._docTfs = null;
    this._docLens = null;
    this._df = null;
    this._N = 0;
    this._avgDl = 0;
  }
}

function tokenize(text) {
  if (!text) return [];
  return text
    .toLowerCase()
    .replace(/<[@#!][^>]*>/g, ' ')             // Slack mentions / channel refs
    .replace(/<https?:\/\/[^>|]+(\|[^>]+)?>/g, ' ') // Slack-formatted URLs
    .replace(/[`*_~]/g, ' ')                   // Slack/markdown formatting
    .replace(/[^a-z0-9_.\-\s]/g, ' ')          // keep tech-friendly chars (._ -)
    .split(/\s+/)
    .filter((t) => t.length >= 2 && t.length <= 40 && !STOPWORDS.has(t));
}

function truncate(s, n) {
  if (!s) return '';
  return s.length > n ? s.slice(0, n) + '…' : s;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
