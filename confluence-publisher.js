import fs from 'fs/promises';
import path from 'path';

/**
 * Confluence aggregator (prototype). Mirrors each week's Slack changelog post to
 * a single Confluence page in the SDK space, newest at top.
 *
 * Design choice: the bot owns the page content. Every Friday we re-render the
 * full body from `.confluence-history.json` (a local cache of past weeks) and
 * push it to Confluence. If a user hand-edits the page between runs, those
 * edits will be overwritten on the next publish — that's a known tradeoff.
 * The alternative (parse-and-merge with the live page body) is fragile across
 * Confluence's storage-format quirks. Document this loudly.
 *
 * Auth: same Atlassian email + API token as Jira. No separate Confluence creds.
 */

const HISTORY_PATH = path.join(process.cwd(), '.confluence-history.json');
const PAGE_INFO_PATH = path.join(process.cwd(), '.confluence-page.json');

export async function publishToConfluence({
  groups,
  prs,
  tickets,
  userMap,
  weekStart,
  weekEnd,
  jiraEmail,
  jiraApiToken,
  jiraBaseUrl,
  spaceKey,
  pageTitle = 'SDK Weekly Changelog',
  parentPageId,
  log = console,
} = {}) {
  if (!spaceKey) {
    log.info?.('[confluence] CONFLUENCE_SPACE_KEY not set — skipping publish');
    return null;
  }
  if (!jiraEmail || !jiraApiToken) {
    log.warn?.('[confluence] missing Atlassian credentials — skipping publish');
    return null;
  }

  const auth = `Basic ${Buffer.from(`${jiraEmail}:${jiraApiToken}`).toString('base64')}`;

  // 1. Update local history. Re-running for the same week replaces that week's
  //    entry rather than duplicating — useful if someone reruns `npm run
  //    changelog` after fixing a bug.
  const history = await loadHistory();
  const thisWeek = {
    weekStart,
    weekEnd,
    publishedAt: new Date().toISOString(),
    html: renderWeekHtml({ groups, prs, tickets, userMap, weekStart, weekEnd, jiraBaseUrl }),
  };
  const dupIdx = history.findIndex((e) => e.weekStart === weekStart && e.weekEnd === weekEnd);
  if (dupIdx >= 0) {
    log.info?.(`[confluence] replacing existing entry for ${weekStart} → ${weekEnd}`);
    history[dupIdx] = thisWeek;
  } else {
    history.unshift(thisWeek);
  }
  // Keep history sorted newest-first; tolerates manual edits to the cache file.
  history.sort((a, b) => (a.weekStart < b.weekStart ? 1 : a.weekStart > b.weekStart ? -1 : 0));
  await saveHistory(history);

  const body = renderFullBody({ history });

  // 2. Resolve target page: cached id → search by title → create.
  const cached = await loadPageInfo();
  let pageId = cached.pageId;

  if (!pageId) {
    const found = await findPageByTitle({ jiraBaseUrl, auth, spaceKey, title: pageTitle });
    if (found) {
      pageId = found.id;
      log.info?.(`[confluence] found existing page by title: id=${pageId}`);
    }
  }

  // 3. Create or update.
  if (!pageId) {
    const created = await createPage({
      jiraBaseUrl,
      auth,
      spaceKey,
      parentPageId,
      title: pageTitle,
      body,
    });
    pageId = created.id;
    log.info?.(`[confluence] created page id=${pageId}`);
    await savePageInfo({ pageId });
    return {
      pageId,
      version: 1,
      url: `${jiraBaseUrl}/wiki${created._links?.webui || ''}`,
    };
  }

  // Updating requires the current version number — fetch it fresh every time
  // so manual edits in Confluence don't cause version conflicts.
  const current = await getPage({ jiraBaseUrl, auth, pageId });
  const updated = await updatePage({
    jiraBaseUrl,
    auth,
    pageId,
    title: pageTitle,
    body,
    version: current.version.number + 1,
  });
  log.info?.(`[confluence] updated page id=${pageId} → version ${updated.version.number}`);
  await savePageInfo({ pageId, lastVersion: updated.version.number });
  return {
    pageId,
    version: updated.version.number,
    url: `${jiraBaseUrl}/wiki${updated._links?.webui || ''}`,
  };
}

// ---------- Rendering ----------

function renderFullBody({ history }) {
  const intro =
    '<p><em>Auto-generated weekly summary of merged work in the SDK repos. ' +
    'Posted to <code>#sdk2-sim-support</code> every Friday at 5pm ET and mirrored here. ' +
    'Audience: content authors using the SDK. Newest week at the top.</em></p>';
  if (history.length === 0) return intro;
  const weeks = history.map((w) => w.html).join('<hr/>');
  return `${intro}<hr/>${weeks}`;
}

function renderWeekHtml({ groups, prs, tickets, userMap, weekStart, weekEnd, jiraBaseUrl }) {
  const prByKey = new Map(prs.map((p) => [`${p.repo}#${p.number}`, p]));
  const ticketByKey = new Map(tickets.map((t) => [t.key, t]));

  const lines = [];
  lines.push(`<h2>${escapeHtml(formatHumanDate(weekStart))} – ${escapeHtml(formatHumanDate(weekEnd))}</h2>`);

  for (const group of groups || []) {
    if (!group.items?.length) continue;
    lines.push(`<h3>${escapeHtml(group.emoji)} ${escapeHtml(group.title)}</h3>`);
    lines.push('<ul>');
    for (const item of group.items) {
      const itemPrs = (item.prRefs || [])
        .map((r) => prByKey.get(`${r.repo}#${r.number}`))
        .filter(Boolean);
      const itemTickets = (item.jiraKeys || [])
        .map((k) => ticketByKey.get(k))
        .filter(Boolean);

      const { builders, reviewers } = resolveAttribution({ itemPrs, itemTickets, userMap });

      const refs = [
        ...itemTickets.map(
          (t) => `<a href="${escapeHtml(`${jiraBaseUrl}/browse/${t.key}`)}">${escapeHtml(t.key)}</a>`,
        ),
        ...itemPrs.map((p) => {
          const prAnchor = `<a href="${escapeHtml(p.url)}">${escapeHtml(shortRepoName(p.repo))} #${p.number}</a>`;
          if (!p.developVersion) return prAnchor;
          // Mirror the Slack renderer: PR link + version link to release tag.
          const releaseUrl = p.url.replace(/\/pull\/\d+$/, `/releases/tag/${p.developVersion}`);
          const releaseAnchor = `<a href="${escapeHtml(releaseUrl)}">${escapeHtml(p.developVersion)}</a>`;
          return `${prAnchor} (${releaseAnchor})`;
        }),
      ];

      lines.push('<li>');
      lines.push(escapeHtml(item.summary));
      const credit = formatCredit(builders, reviewers);
      const trailer = [credit, refs.length ? refs.join(' · ') : ''].filter(Boolean);
      if (trailer.length > 0) {
        lines.push(`<br/>${trailer.join(' — ')}`);
      }
      lines.push('</li>');
    }
    lines.push('</ul>');
  }
  return lines.join('');
}

// Same attribution rules as the Slack renderer in weekly-changelog.js — kept
// in sync deliberately. If you tweak one, tweak the other.
function resolveAttribution({ itemPrs, itemTickets, userMap }) {
  const builders = new Set();
  const reviewers = new Set();
  for (const pr of itemPrs) {
    if (pr.author?.login) {
      const display = userMap.github[pr.author.login]?.displayName;
      if (display) builders.add(display);
    }
    for (const r of pr.reviews || []) {
      if (!r.author?.login || r.author.login === pr.author?.login) continue;
      if (r.state === 'COMMENTED' || r.state === 'PENDING') continue;
      const display = userMap.github[r.author.login]?.displayName;
      if (display) reviewers.add(display);
    }
  }
  if (itemPrs.length === 0) {
    for (const t of itemTickets) {
      const accountId = t.fields?.assignee?.accountId || t.assignee?.accountId;
      if (accountId) {
        const display = userMap.jira[accountId]?.displayName;
        if (display) builders.add(display);
      }
    }
  }
  return { builders, reviewers };
}

function formatCredit(builders, reviewers) {
  const parts = [];
  if (builders.size > 0) {
    parts.push(`Built by ${[...builders].map((n) => `<strong>${escapeHtml(n)}</strong>`).join(', ')}`);
  }
  if (reviewers.size > 0) {
    parts.push(
      `reviewed by ${[...reviewers].map((n) => `<strong>${escapeHtml(n)}</strong>`).join(', ')}`,
    );
  }
  if (parts.length === 0) return '';
  return `<em>${parts.join(' · ')}</em>`;
}

function shortRepoName(repo) {
  return repo.replace(/^TransfrVR_/, '');
}

function formatHumanDate(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
}

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// ---------- Confluence REST (v1; takes spaceKey directly, simpler than v2) ----------

async function findPageByTitle({ jiraBaseUrl, auth, spaceKey, title }) {
  const url = new URL('/wiki/rest/api/content', jiraBaseUrl);
  url.searchParams.set('spaceKey', spaceKey);
  url.searchParams.set('title', title);
  url.searchParams.set('type', 'page');
  url.searchParams.set('expand', 'version');
  const res = await fetch(url, { headers: { Authorization: auth, Accept: 'application/json' } });
  if (!res.ok) {
    throw new Error(`Confluence findPageByTitle failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
  }
  const data = await res.json();
  const hit = data.results?.[0];
  if (!hit) return null;
  return { id: hit.id, version: hit.version?.number || 1 };
}

async function getPage({ jiraBaseUrl, auth, pageId }) {
  const url = new URL(`/wiki/rest/api/content/${pageId}`, jiraBaseUrl);
  url.searchParams.set('expand', 'version,body.storage');
  const res = await fetch(url, { headers: { Authorization: auth, Accept: 'application/json' } });
  if (!res.ok) {
    throw new Error(`Confluence getPage failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
  }
  return res.json();
}

async function createPage({ jiraBaseUrl, auth, spaceKey, parentPageId, title, body }) {
  const url = new URL('/wiki/rest/api/content', jiraBaseUrl);
  const payload = {
    type: 'page',
    title,
    space: { key: spaceKey },
    body: { storage: { value: body, representation: 'storage' } },
  };
  if (parentPageId) payload.ancestors = [{ id: parentPageId }];
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: auth,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    throw new Error(`Confluence createPage failed (${res.status}): ${(await res.text()).slice(0, 500)}`);
  }
  return res.json();
}

async function updatePage({ jiraBaseUrl, auth, pageId, title, body, version }) {
  const url = new URL(`/wiki/rest/api/content/${pageId}`, jiraBaseUrl);
  const payload = {
    id: pageId,
    type: 'page',
    title,
    body: { storage: { value: body, representation: 'storage' } },
    version: { number: version },
  };
  const res = await fetch(url, {
    method: 'PUT',
    headers: {
      Authorization: auth,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    throw new Error(`Confluence updatePage failed (${res.status}): ${(await res.text()).slice(0, 500)}`);
  }
  return res.json();
}

// ---------- Local persistence ----------

async function loadHistory() {
  try {
    const raw = await fs.readFile(HISTORY_PATH, 'utf-8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function saveHistory(history) {
  await fs.writeFile(HISTORY_PATH, JSON.stringify(history, null, 2));
}

async function loadPageInfo() {
  try {
    const raw = await fs.readFile(PAGE_INFO_PATH, 'utf-8');
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

async function savePageInfo(info) {
  await fs.writeFile(PAGE_INFO_PATH, JSON.stringify(info, null, 2));
}
