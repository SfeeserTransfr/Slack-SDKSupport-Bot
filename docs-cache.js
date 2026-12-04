import fs from 'fs/promises';
import path from 'path';
import { Bm25Index } from './bm25.js';

const CACHE_PATH = path.join(process.cwd(), '.docs-cache.json');

const TITLE_SUFFIX = /\s*\|\s*Transfr SDK Documentation\s*$/;
const CHUNK_CHARS = 1500;
const CHUNK_OVERLAP = 200;

// Every guide page's indexed text is "<title> <badge> <body>". The badge is the docs build's
// own verification stamp, so we lift it into fields and keep it out of the searchable body.
const CHECKED_BADGE =
  /^(\d+) checks? passing\s*·\s*([^·]+?)\s*·\s*against\s+(\S+?)@(\w+)\s*·\s*(\d{4}-\d{2}-\d{2})\s*/;
const UNCHECKED_BADGE =
  /^Not machine-checked\s*·\s*(.*?)Nothing on this page is pinned to source\.\s*(?:What this means\s*)?/;
const LAST_REVIEWED = /^Last reviewed:\s*(\d{4}-\d{2}-\d{2})/;

/**
 * Searchable copy of the Transfr SDK docs site (DocFX), built from the site's own
 * search index (`/index.json`): one GET returns the full text of every page, so there
 * is no crawling and no auth (the Pages site is public).
 *
 * Only `guides/` pages are kept. The ~3,400 generated API pages would swamp BM25 with
 * type-name matches and rarely answer a support question on their own.
 *
 * Freshness: `asOf` is the date the page was last checked against SDK source (from its
 * badge), else its "Last reviewed" date, else null. Most unchecked pages are prose
 * ported from the old help site, so the publish date would overstate how fresh they are.
 */
export class DocsCache {
  constructor({ siteUrl }) {
    this.siteUrl = siteUrl.replace(/\/+$/, '');
    this.pages = []; // { href, url, title, body, checks, tier, checkedAgainst, asOf }
    this.etag = null;
    this.fetchedAt = 0;
    this._buildSearchIndex();
  }

  get ready() {
    return this.pages.length > 0;
  }

  async load() {
    try {
      const data = JSON.parse(await fs.readFile(CACHE_PATH, 'utf-8'));
      this.pages = data.pages || [];
      this.etag = data.etag || null;
      this.fetchedAt = data.fetchedAt || 0;
      this._buildSearchIndex();
      console.log(
        `[docs] loaded ${this.pages.length} pages from disk (fetched ${new Date(this.fetchedAt).toISOString()})`,
      );
    } catch (_) {
      console.log('[docs] no docs cache on disk, will fetch from site');
    }
  }

  /**
   * Re-pull the site index. Conditional on ETag, so an unchanged site costs one 304.
   * Throws on network/parse failure; the caller keeps serving the previous copy.
   */
  async refresh() {
    const res = await fetch(`${this.siteUrl}/index.json`, {
      headers: this.etag && this.ready ? { 'If-None-Match': this.etag } : {},
      signal: AbortSignal.timeout(60000),
    });
    if (res.status === 304) {
      this.fetchedAt = Date.now();
      console.log(`[docs] site unchanged since last fetch (${this.pages.length} pages)`);
      return false;
    }
    if (!res.ok) throw new Error(`GET index.json returned ${res.status}`);

    const index = await res.json();
    const pages = Object.values(index)
      .filter((e) => e?.href?.startsWith('guides/'))
      .map((e) => this._parsePage(e));

    // A docs build that changes its index format would parse to nothing; keep the old copy.
    if (pages.length === 0) {
      throw new Error('index.json had no guides/ pages — format changed?');
    }

    this.pages = pages;
    this.etag = res.headers.get('etag');
    this.fetchedAt = Date.now();
    this._buildSearchIndex();
    await fs.writeFile(
      CACHE_PATH,
      JSON.stringify({ pages: this.pages, etag: this.etag, fetchedAt: this.fetchedAt }),
    );
    const checked = pages.filter((p) => p.checks > 0).length;
    console.log(`[docs] fetched ${pages.length} pages from ${this.siteUrl} (${checked} machine-checked)`);
    return true;
  }

  /**
   * Top `limit` pages for a question, as { pageIndex, score, excerpt }. Search runs over
   * ~1.5K-char chunks so a long page is matched on its relevant section, and that
   * section is what the matcher sees.
   */
  search(query, limit = 8) {
    const best = new Map(); // pageIndex -> { score, chunkIndex }
    for (const { index, score } of this._index.search(query, this._chunks.length)) {
      const { pageIndex } = this._chunks[index];
      if (!best.has(pageIndex)) best.set(pageIndex, { score, chunkIndex: index });
      if (best.size >= limit) break;
    }
    return [...best].map(([pageIndex, { score, chunkIndex }]) => ({
      pageIndex,
      score,
      excerpt: this._chunks[chunkIndex].text,
    }));
  }

  /** Render search results for the matcher, tagged [D<pageIndex>]. */
  toContextDocument(results) {
    return results
      .map(({ pageIndex, excerpt }) => {
        const p = this.pages[pageIndex];
        const freshness = p.checks > 0
          ? `as_of=${p.asOf} (checked against ${p.checkedAgainst})`
          : p.asOf
            ? `as_of=${p.asOf} (reviewed by hand, not machine-checked)`
            : 'as_of=unknown (not machine-checked)';
        return `[D${pageIndex}] title="${p.title}" ${freshness}\nEXCERPT: ${excerpt}`;
      })
      .join('\n\n---\n\n');
  }

  getPage(i) {
    return this.pages[i];
  }

  // ---- internals ----

  _parsePage(entry) {
    const title = (entry.title || '').replace(TITLE_SUFFIX, '').trim();
    let body = (entry.summary || '').trim();
    if (body.startsWith(title)) body = body.slice(title.length).trim();

    let checks = 0;
    let tier = null;
    let checkedAgainst = null;
    let asOf = null;
    const checked = body.match(CHECKED_BADGE);
    const unchecked = !checked && body.match(UNCHECKED_BADGE);
    if (checked) {
      checks = parseInt(checked[1], 10);
      tier = checked[2];
      checkedAgainst = `${checked[3]}@${checked[4]}`;
      asOf = checked[5];
      body = body.slice(checked[0].length);
    } else if (unchecked) {
      tier = unchecked[1].trim();
      body = body.slice(unchecked[0].length);
      asOf = body.match(LAST_REVIEWED)?.[1] || null;
    }

    return {
      href: entry.href,
      url: `${this.siteUrl}/${entry.href}`,
      title,
      body,
      checks,
      tier,
      checkedAgainst,
      asOf,
    };
  }

  _buildSearchIndex() {
    this._chunks = [];
    this.pages.forEach((p, pageIndex) => {
      for (const text of chunkText(p.body)) this._chunks.push({ pageIndex, text });
    });
    // Title goes into every chunk so a title hit lifts the whole page.
    this._index = new Bm25Index(
      this._chunks.map((c) => `${this.pages[c.pageIndex].title}\n${c.text}`),
    );
  }
}

function chunkText(text) {
  const chunks = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + CHUNK_CHARS, text.length);
    if (end < text.length) {
      const sentenceEnd = text.lastIndexOf('. ', end);
      if (sentenceEnd > start + CHUNK_CHARS / 2) end = sentenceEnd + 1;
    }
    chunks.push(text.slice(start, end).trim());
    if (end >= text.length) break;
    const nextWord = text.indexOf(' ', end - CHUNK_OVERLAP);
    start = nextWord > start && nextWord < end ? nextWord + 1 : end;
  }
  return chunks.filter(Boolean);
}
