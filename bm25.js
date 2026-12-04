/**
 * BM25 lexical search shared by the thread cache and the docs cache.
 * Pure JS, no dependencies — see CLAUDE.md for why this isn't embeddings.
 */

// Tiny stopword list — we keep it minimal because BM25's IDF naturally
// down-weights common terms. Stripping too many words would erode signal
// from technical questions (e.g. "do I", "can I", "should X").
const STOPWORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'but', 'to', 'of', 'in', 'on', 'at', 'for',
  'with', 'by', 'is', 'are', 'was', 'were', 'be', 'been', 'being', 'have',
  'has', 'had', 'this', 'that', 'these', 'those', 'as', 'from', 'it', 'its',
  'my', 'your', 'our', 'their', 'so', 'just', 'also', 'too', 'than', 'then',
]);

export class Bm25Index {
  constructor(texts, { k1 = 1.5, b = 0.75 } = {}) {
    this.k1 = k1;
    this.b = b;
    this.docTfs = [];
    this.docLens = [];
    this.df = new Map();

    for (const text of texts) {
      const tokens = tokenize(text);
      const tf = new Map();
      for (const tok of tokens) tf.set(tok, (tf.get(tok) || 0) + 1);
      this.docTfs.push(tf);
      this.docLens.push(tokens.length);
      for (const tok of tf.keys()) {
        this.df.set(tok, (this.df.get(tok) || 0) + 1);
      }
    }

    this.size = texts.length;
    this.avgDl = this.size ? this.docLens.reduce((a, b) => a + b, 0) / this.size : 0;
  }

  /** Top `limit` documents as { index, score }, best first. */
  search(query, limit = 50) {
    if (this.size === 0) return [];
    const queryTokens = [...new Set(tokenize(query))];
    if (queryTokens.length === 0) return [];

    const { k1, b } = this;
    const scored = [];
    for (let i = 0; i < this.size; i++) {
      const tf = this.docTfs[i];
      const dl = this.docLens[i];
      let score = 0;
      for (const q of queryTokens) {
        const f = tf.get(q) || 0;
        if (f === 0) continue;
        const df = this.df.get(q) || 0;
        const idf = Math.log(1 + (this.size - df + 0.5) / (df + 0.5));
        const num = f * (k1 + 1);
        const denom = f + k1 * (1 - b + (b * dl) / (this.avgDl || 1));
        score += idf * (num / denom);
      }
      if (score > 0) scored.push({ index: i, score });
    }

    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, limit);
  }
}

export function tokenize(text) {
  if (!text) return [];
  return text
    .toLowerCase()
    .replace(/<[@#!][^>]*>/g, ' ')             // Slack mentions / channel refs
    .replace(/<https?:\/\/[^>|]+(\|[^>]+)?>/g, ' ') // Slack-formatted URLs
    .replace(/[`*_~]/g, ' ')                   // Slack/markdown formatting
    .replace(/[^a-z0-9_.\-\s]/g, ' ')          // keep tech-friendly chars (._ -)
    .split(/\s+/)
    // Sentence punctuation would otherwise glue onto words ("package." never matches "package").
    .map((t) => t.replace(/^[.\-]+|[.\-]+$/g, ''))
    .filter((t) => t.length >= 2 && t.length <= 40 && !STOPWORDS.has(t));
}
