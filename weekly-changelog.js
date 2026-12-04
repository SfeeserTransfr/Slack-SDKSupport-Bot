import { execFile } from 'child_process';
import { promisify } from 'util';
import fs from 'fs/promises';
import path from 'path';
import { ChangelogSummarizer } from './changelog-summarizer.js';
import { publishToConfluence } from './confluence-publisher.js';

const execFileP = promisify(execFile);

const USER_MAP_PATH = path.join(process.cwd(), '.user-map.json');
const LAST_FIRE_PATH = path.join(process.cwd(), '.changelog-last-fire.json');
const ZWS = '​'; // Zero-width space — `@​Name` looks like a mention but doesn't ping.

// Default org/repo set — override via env. CHANGELOG_REPOS is comma-separated.
const DEFAULT_REPOS = [
  'TransfrVR_Core',
  'TransfrVR_NodeFlowTool',
  'TransfrVR_AssessmentPackage',
  'TransfrVR_QATools',
];

const JIRA_KEY_REGEX = /\b(ENG-\d+)\b/g;

/**
 * One end-to-end run of the weekly changelog pipeline:
 *   1. Pull merged PRs to develop across the configured repos in the past 7 days.
 *   2. Pull Jira tickets resolved in the past 7 days for SDK-* components,
 *      plus any tickets referenced in those PR bodies (catches mis-tagged work).
 *   3. Resolve every contributor's Slack identity (cached on disk).
 *   4. Hand the bundle to Claude to draft user-facing summaries grouped by theme.
 *   5. Render with safe `@​Name` mentions (visible but no notification).
 *   6. Post to Slack — unless dryRun, in which case return the rendered text.
 *
 * Auth notes:
 *   - GitHub: shells out to `gh` (the locally-authenticated CLI).
 *   - Jira: REST with JIRA_EMAIL + JIRA_API_TOKEN basic auth.
 *   - Slack: provided WebClient (the one from the Bolt app).
 *   - Claude: ChangelogSummarizer uses the local Claude Code login, same as matcher.js.
 */
export async function runWeeklyChangelog({
  slackClient,
  channelId,
  org = 'Transfr-Inc',
  repos = DEFAULT_REPOS,
  jiraEmail,
  jiraApiToken,
  jiraBaseUrl = 'https://transfrvr.atlassian.net',
  jiraCloudId,
  daysBack = 7,
  // Optional window-start override. If set, takes precedence over daysBack.
  // YYYY-MM-DD string or Date. Used by the scheduler to auto-bundle missed
  // weeks: passes the last fire date so the next post covers everything
  // since then, not just the last 7 days.
  since,
  dryRun = false,
  // Optional Confluence mirror (prototype). Skipped entirely if spaceKey is unset.
  confluenceSpaceKey,
  confluencePageTitle,
  confluenceParentPageId,
  // Prototype testing aid: run the whole pipeline (Claude, Confluence) but
  // skip the chat.postMessage call. Useful for iterating on the Confluence
  // publisher without re-posting to Slack. Don't ship a production fire that
  // sets this — there'd be a Confluence record with no Slack counterpart.
  skipSlack = false,
  log = console,
} = {}) {
  if (!slackClient) throw new Error('runWeeklyChangelog: slackClient is required');
  if (!channelId) throw new Error('runWeeklyChangelog: channelId is required');
  if (!jiraEmail || !jiraApiToken) {
    throw new Error('runWeeklyChangelog: JIRA_EMAIL and JIRA_API_TOKEN are required');
  }

  const now = new Date();
  let weekStart;
  if (since) {
    // Parse as a UTC date so "2026-06-05" means start-of-day UTC, consistent
    // with how dueDateOrNull formats the lastFireDate.
    weekStart = since instanceof Date ? since : new Date(`${since}T00:00:00Z`);
    log.info(`[changelog] using since=${since} (overrides daysBack=${daysBack})`);
  } else {
    weekStart = new Date(now.getTime() - daysBack * 24 * 60 * 60 * 1000);
  }
  const weekStartIso = weekStart.toISOString().slice(0, 10);
  const weekEndIso = now.toISOString().slice(0, 10);

  log.info(`[changelog] window: ${weekStartIso} → ${weekEndIso}`);
  log.info(`[changelog] repos: ${repos.join(', ')}`);

  const userMap = await loadUserMap();

  // 1. GitHub PRs
  const allPrs = [];
  for (const repo of repos) {
    const prs = await fetchMergedPrs({ org, repo, sinceIso: weekStartIso });
    log.info(`[changelog] ${repo}: ${prs.length} merged PR(s) to develop`);
    allPrs.push(...prs.map((p) => ({ ...p, repo })));
  }

  if (allPrs.length === 0) {
    log.info('[changelog] no merged PRs across any repo in the window — nothing to post.');
    return null;
  }

  // 2. Jira tickets — both component-resolved and PR-referenced.
  const jiraKeysFromPrs = new Set();
  for (const pr of allPrs) {
    const haystack = `${pr.title || ''}\n${pr.body || ''}`;
    for (const match of haystack.matchAll(JIRA_KEY_REGEX)) {
      jiraKeysFromPrs.add(match[1]);
    }
  }

  const componentTickets = await fetchSdkTicketsResolvedSince({
    jiraBaseUrl,
    jiraEmail,
    jiraApiToken,
    daysBack,
  });
  log.info(`[changelog] ${componentTickets.length} Jira ticket(s) via SDK component filter`);

  const referencedKeysOnly = [...jiraKeysFromPrs].filter(
    (k) => !componentTickets.find((t) => t.key === k),
  );
  let referencedTickets = [];
  if (referencedKeysOnly.length > 0) {
    referencedTickets = await fetchTicketsByKeys({
      keys: referencedKeysOnly,
      jiraBaseUrl,
      jiraEmail,
      jiraApiToken,
    });
    log.info(
      `[changelog] ${referencedTickets.length} extra Jira ticket(s) pulled by PR reference`,
    );
  }

  const allTickets = [...componentTickets, ...referencedTickets];

  // 3. Resolve every contributor we'll need to attribute, before calling Claude.
  // We do this up front so the bundle can include resolved display names —
  // but Claude is told NOT to do attribution; the renderer mechanically derives it.
  const ghLogins = new Set();
  for (const pr of allPrs) {
    if (pr.author?.login) ghLogins.add(pr.author.login);
    for (const r of pr.reviews || []) {
      if (r.author?.login) ghLogins.add(r.author.login);
    }
  }
  const jiraAccountIds = new Set();
  for (const t of allTickets) {
    if (t.assignee?.accountId) jiraAccountIds.add(t.assignee.accountId);
  }

  for (const login of ghLogins) {
    if (!userMap.github[login]) {
      userMap.github[login] = await resolveGithubLogin({ login, slackClient, log });
    }
  }
  for (const accountId of jiraAccountIds) {
    if (!userMap.jira[accountId]) {
      const ticket = allTickets.find((t) => t.assignee?.accountId === accountId);
      userMap.jira[accountId] = await resolveJiraAccount({
        accountId,
        email: ticket?.assignee?.emailAddress,
        displayName: ticket?.assignee?.displayName,
        slackClient,
        log,
      });
    }
  }

  await saveUserMap(userMap);

  // 4. Build a lean bundle for Claude. We strip noise (review timestamps, avatars,
  // etc.) and keep just enough for it to write summaries and pick groupings.
  const bundle = {
    prs: allPrs.map((pr) => ({
      repo: pr.repo,
      number: pr.number,
      title: pr.title,
      body: truncate(pr.body || '', 2000),
      mergedAt: pr.mergedAt,
      url: pr.url,
    })),
    tickets: allTickets.map((t) => ({
      key: t.key,
      summary: t.fields?.summary || t.summary,
      issueType: t.fields?.issuetype?.name || t.issueType,
      components: (t.fields?.components || t.components || []).map((c) => c.name),
      labels: t.fields?.labels || t.labels || [],
      resolvedAt: t.fields?.resolutiondate || t.resolutiondate,
    })),
  };

  // 5. Claude → grouped summaries.
  const summarizer = new ChangelogSummarizer();
  log.info(
    `[changelog] sending bundle to Claude: ${bundle.prs.length} PR(s), ${bundle.tickets.length} ticket(s)`,
  );
  const { groups } = await summarizer.summarize({
    bundle,
    weekStart: weekStartIso,
    weekEnd: weekEndIso,
  });

  if (!groups || groups.length === 0) {
    log.info('[changelog] Claude returned no user-facing groups — nothing to post.');
    return null;
  }

  // 6. Render. Mechanical attribution from PR/ticket data, not from Claude.
  const rendered = renderChangelog({
    groups,
    prs: allPrs,
    tickets: allTickets,
    userMap,
    weekStart: weekStartIso,
    weekEnd: weekEndIso,
    org,
    jiraBaseUrl,
  });

  if (dryRun) {
    log.info('[changelog] dry-run mode — returning rendered text without posting');
    return { rendered, groups, bundle };
  }

  let postTs = null;
  if (skipSlack) {
    log.info('[changelog] skipSlack=true — not calling chat.postMessage');
  } else {
    const res = await slackClient.chat.postMessage({
      channel: channelId,
      text: rendered,
      unfurl_links: false,
      unfurl_media: false,
    });
    postTs = res.ts;
    log.info(`[changelog] posted to ${channelId} (ts=${res.ts})`);
  }

  // Optional second destination: Confluence aggregate page. Failures here
  // don't roll back the Slack post — we already shipped the user-facing
  // artifact. Just log and move on.
  let confluence = null;
  if (confluenceSpaceKey) {
    try {
      confluence = await publishToConfluence({
        groups,
        prs: allPrs,
        tickets: allTickets,
        userMap,
        weekStart: weekStartIso,
        weekEnd: weekEndIso,
        jiraEmail,
        jiraApiToken,
        jiraBaseUrl,
        spaceKey: confluenceSpaceKey,
        pageTitle: confluencePageTitle,
        parentPageId: confluenceParentPageId,
        log,
      });
      if (confluence?.url) log.info(`[changelog] confluence: ${confluence.url}`);
    } catch (err) {
      log.error?.('[changelog] confluence publish failed (non-fatal):', err.message || err);
    }
  }

  return { rendered, groups, bundle, ts: postTs, confluence };
}

// ---------- GitHub ----------

async function fetchMergedPrs({ org, repo, sinceIso }) {
  // We use --base develop so working/stable branches are excluded by design.
  // We pull `reviews` so we can credit reviewers later — author-self comments
  // are filtered in renderChangelog(). We pull `comments` to find the
  // semantic-release bot's "included in version X.Y.Z-develop.NN" notice.
  const args = [
    'pr', 'list',
    '--repo', `${org}/${repo}`,
    '--base', 'develop',
    '--state', 'merged',
    '--search', `merged:>=${sinceIso}`,
    '--limit', '50',
    '--json', 'number,title,body,mergedAt,author,url,reviews,comments',
  ];
  let stdout;
  try {
    ({ stdout } = await execFileP('gh', args, { maxBuffer: 8 * 1024 * 1024 }));
  } catch (err) {
    // gh exits non-zero on auth failure / rate limit — surface it cleanly.
    throw new Error(`gh pr list failed for ${repo}: ${err.stderr || err.message}`);
  }
  const prs = JSON.parse(stdout || '[]');
  for (const pr of prs) {
    pr.developVersion = extractDevelopVersion(pr);
  }
  return prs;
}

// semantic-release leaves two comments per PR — one for the develop pre-release
// (e.g. "8.0.0-develop.30") and one for the eventual stable release ("8.1.0").
// We surface only the develop version: that's what users in #sdk2-sim-support
// need to grab the package containing this week's changes. PRs that only ever
// shipped to stable (no develop pre-release) return null and render without a
// version — see QATools #4 in the May 1 2026 run.
function extractDevelopVersion(pr) {
  for (const c of pr.comments || []) {
    // Match by content pattern, not author, in case the bot is renamed.
    // The phrase is specific enough that it won't match human comments.
    const m = c.body?.match(/included in version\s+(\d+\.\d+\.\d+-develop(?:\.\d+)?)/i);
    if (m) return m[1];
  }
  return null;
}

// pr.url -> https://github.com/{org}/{repo}/releases/tag/{version}
function releaseUrlFromPr(pr, version) {
  return pr.url.replace(/\/pull\/\d+$/, `/releases/tag/${version}`);
}

// ---------- Jira ----------

function jiraAuthHeader(email, token) {
  const b64 = Buffer.from(`${email}:${token}`).toString('base64');
  return `Basic ${b64}`;
}

async function jiraSearch({ jql, jiraBaseUrl, jiraEmail, jiraApiToken, fields }) {
  const url = new URL('/rest/api/3/search/jql', jiraBaseUrl);
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: jiraAuthHeader(jiraEmail, jiraApiToken),
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({ jql, fields, maxResults: 100 }),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Jira search failed (${res.status}): ${text.slice(0, 300)}`);
  }
  const data = await res.json();
  return data.issues || [];
}

async function fetchSdkTicketsResolvedSince({
  jiraBaseUrl,
  jiraEmail,
  jiraApiToken,
  daysBack,
}) {
  // We query SDK-* components by exact name. componentMatch() is not supported
  // on this Jira instance — confirmed empirically. Add new SDK-* components here
  // as they're created.
  const components = ['SDK-Core', 'SDK-Dev', 'SDK-NodeFlow', 'SDK-Assessment', 'SDK-QA', 'SDK-QATools', 'SDK-Tools'];
  const componentList = components.map((c) => `"${c}"`).join(', ');
  const jql = `project = ENG AND statusCategory = Done AND resolved >= -${daysBack}d AND component in (${componentList}) ORDER BY resolved DESC`;
  return jiraSearch({
    jql,
    jiraBaseUrl,
    jiraEmail,
    jiraApiToken,
    fields: ['summary', 'status', 'components', 'issuetype', 'resolutiondate', 'labels', 'assignee'],
  });
}

async function fetchTicketsByKeys({ keys, jiraBaseUrl, jiraEmail, jiraApiToken }) {
  if (keys.length === 0) return [];
  const list = keys.map((k) => `"${k}"`).join(', ');
  const jql = `key in (${list})`;
  return jiraSearch({
    jql,
    jiraBaseUrl,
    jiraEmail,
    jiraApiToken,
    fields: ['summary', 'status', 'components', 'issuetype', 'resolutiondate', 'labels', 'assignee'],
  });
}

// ---------- User resolution ----------

async function resolveGithubLogin({ login, slackClient, log }) {
  // gh login → real name via `gh api users/<login>` → Slack lookup by email then by name.
  let displayName = login;
  let email = null;
  try {
    const { stdout } = await execFileP('gh', ['api', `users/${login}`]);
    const data = JSON.parse(stdout);
    if (data.name) displayName = data.name;
    if (data.email) email = data.email;
  } catch (err) {
    log.warn?.(`[user-map] gh api users/${login} failed: ${err.stderr || err.message}`);
  }

  let slackId = null;
  if (email) {
    slackId = await slackLookupByEmail(slackClient, email, log);
  }
  if (!slackId) {
    slackId = await slackSearchByName(slackClient, displayName, log);
  }
  if (!slackId) {
    log.warn?.(`[user-map] no Slack match for github=${login} (displayName=${displayName})`);
  }
  return { slackId, displayName };
}

async function resolveJiraAccount({ accountId, email, displayName, slackClient, log }) {
  let slackId = null;
  if (email) {
    slackId = await slackLookupByEmail(slackClient, email, log);
  }
  if (!slackId && displayName) {
    slackId = await slackSearchByName(slackClient, displayName, log);
  }
  if (!slackId) {
    log.warn?.(`[user-map] no Slack match for jira=${accountId} (displayName=${displayName})`);
  }
  return { slackId, displayName: displayName || accountId };
}

// Track scope warnings so we don't spam the log with the same error N times
// per run. The bot can still produce a usable changelog without these scopes —
// it just falls back to displayName-only attribution (no Slack @-affordance).
const _scopeWarned = new Set();
function warnScopeOnce(scope, log) {
  if (_scopeWarned.has(scope)) return;
  _scopeWarned.add(scope);
  log.warn?.(
    `[user-map] Slack scope '${scope}' is missing — names will render without @ affordance. Add it to the bot's OAuth scopes and reinstall the app to enable live lookups.`,
  );
}

async function slackLookupByEmail(slackClient, email, log) {
  try {
    const res = await slackClient.users.lookupByEmail({ email });
    return res.user?.id || null;
  } catch (err) {
    if (err.data?.error === 'users_not_found') return null;
    if (err.data?.error === 'missing_scope') {
      warnScopeOnce(err.data.needed || 'users:read.email', log);
      return null;
    }
    throw err;
  }
}

async function slackSearchByName(slackClient, name, log) {
  // Bolt's WebClient doesn't expose users.search (it's a search.* surface).
  // We fall back to scanning users.list — slow on big workspaces but only
  // happens on cache miss, then is cached forever.
  let cursor;
  const target = normalizeName(name);
  try {
    do {
      const res = await slackClient.users.list({ limit: 200, cursor });
      for (const u of res.members || []) {
        if (u.deleted || u.is_bot) continue;
        const candidates = [
          u.real_name,
          u.profile?.real_name,
          u.profile?.display_name,
          u.profile?.real_name_normalized,
          u.profile?.display_name_normalized,
        ].filter(Boolean);
        if (candidates.some((c) => normalizeName(c) === target)) {
          return u.id;
        }
      }
      cursor = res.response_metadata?.next_cursor;
    } while (cursor);
    return null;
  } catch (err) {
    if (err.data?.error === 'missing_scope') {
      warnScopeOnce(err.data.needed || 'users:read', log);
      return null;
    }
    throw err;
  }
}

function normalizeName(s) {
  return (s || '').toLowerCase().replace(/[^a-z]/g, '');
}

// ---------- User map persistence ----------

async function loadUserMap() {
  try {
    const raw = await fs.readFile(USER_MAP_PATH, 'utf-8');
    const parsed = JSON.parse(raw);
    return {
      github: parsed.github || {},
      jira: parsed.jira || {},
    };
  } catch {
    return { github: {}, jira: {} };
  }
}

async function saveUserMap(userMap) {
  await fs.writeFile(USER_MAP_PATH, JSON.stringify(userMap, null, 2));
}

// ---------- Rendering ----------

function renderChangelog({ groups, prs, tickets, userMap, weekStart, weekEnd, org, jiraBaseUrl }) {
  const prByKey = new Map(prs.map((p) => [`${p.repo}#${p.number}`, p]));
  const ticketByKey = new Map(tickets.map((t) => [t.key, t]));

  const lines = [];
  lines.push(`*:clipboard: SDK Weekly Changelog — ${formatHumanDate(weekStart)} → ${formatHumanDate(weekEnd)}*`);
  lines.push('');

  for (const group of groups) {
    if (!group.items || group.items.length === 0) continue;
    lines.push(`*${group.emoji} ${group.title}*`);
    for (const item of group.items) {
      const builders = new Set();
      const reviewers = new Set();

      // Authors come from PRs first; if no PR but a Jira ticket exists, fall back to assignee.
      const itemPrs = (item.prRefs || [])
        .map((r) => prByKey.get(`${r.repo}#${r.number}`))
        .filter(Boolean);
      const itemTickets = (item.jiraKeys || [])
        .map((k) => ticketByKey.get(k))
        .filter(Boolean);

      for (const pr of itemPrs) {
        if (pr.author?.login) {
          const display = mentionFor(userMap.github[pr.author.login]);
          if (display) builders.add(display);
        }
        for (const r of pr.reviews || []) {
          // Author commenting on their own PR isn't a reviewer credit.
          if (!r.author?.login || r.author.login === pr.author?.login) continue;
          // Skip COMMENTED-only states; APPROVED, CHANGES_REQUESTED, DISMISSED all count.
          if (r.state === 'COMMENTED' || r.state === 'PENDING') continue;
          const display = mentionFor(userMap.github[r.author.login]);
          if (display) reviewers.add(display);
        }
      }

      // For ticket-only items (no PR in our 4 repos), credit Jira assignee instead.
      if (itemPrs.length === 0) {
        for (const t of itemTickets) {
          const accountId = t.fields?.assignee?.accountId || t.assignee?.accountId;
          if (accountId) {
            const display = mentionFor(userMap.jira[accountId]);
            if (display) builders.add(display);
          }
        }
      }

      const refs = [
        ...itemTickets.map((t) => slackLink(`${jiraBaseUrl}/browse/${t.key}`, t.key)),
        ...itemPrs.map((p) => {
          const prLink = slackLink(p.url, `${shortRepoName(p.repo)} #${p.number}`);
          if (!p.developVersion) return prLink;
          // Link the version itself to the GitHub release tag so users can
          // jump straight to release notes from the changelog.
          const releaseLink = slackLink(
            releaseUrlFromPr(p, p.developVersion),
            p.developVersion,
          );
          return `${prLink} (${releaseLink})`;
        }),
      ];

      lines.push(`• ${item.summary}`);
      const credit = formatCredit(builders, reviewers);
      const trailer = [credit, refs.join(' · ')].filter(Boolean).join(' — ');
      if (trailer) lines.push(`    ${trailer}`);
    }
    lines.push('');
  }

  lines.push(
    '_Compiled by the SDK support bot. Want to flag a missing change or wrong attribution? Reply in thread._',
  );
  return lines.join('\n');
}

function mentionFor(entry) {
  if (!entry) return null;
  // We deliberately don't use real <@USERID> mentions — see CLAUDE.md.
  // The zero-width space after @ keeps it visible without pinging.
  if (entry.displayName) return `@${ZWS}${entry.displayName}`;
  return null;
}

function formatCredit(builders, reviewers) {
  const parts = [];
  if (builders.size > 0) parts.push(`Built by ${[...builders].join(', ')}`);
  if (reviewers.size > 0) parts.push(`reviewed by ${[...reviewers].join(', ')}`);
  if (parts.length === 0) return '';
  return `_${parts.join(' · ')}_`;
}

function slackLink(url, text) {
  return `<${url}|${text}>`;
}

function shortRepoName(repo) {
  // Slack post is tighter without the TransfrVR_ prefix.
  return repo.replace(/^TransfrVR_/, '');
}

function formatHumanDate(iso) {
  // Parse Y-M-D components directly so the displayed date doesn't drift backward
  // when the runtime is west of UTC (new Date('2026-04-24') is UTC midnight,
  // which is Apr 23 8pm in ET).
  const [y, m, d] = iso.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  });
}

function truncate(s, n) {
  if (s.length <= n) return s;
  return s.slice(0, n) + '…';
}

// ---------- Scheduler ----------

/**
 * Sets up a poll that fires the changelog once per week at the configured day/hour
 * in the configured timezone. Polls every 60s; persists the last fire date so a
 * restart in the firing window doesn't double-post.
 *
 * Returns a stop function for tests.
 */
export function scheduleWeeklyChangelog({
  fireDay = 'Fri',
  fireHour = 17,
  timezone = 'America/New_York',
  pollMs = 60_000,
  run,
  log = console,
}) {
  // In-process mutex. The pipeline takes 30–60s (Claude is slow) and the poll
  // is every 60s, so without this flag two ticks can both pass dueDateOrNull
  // before either finishes writing the lastFireDate marker — and you get a
  // duplicate post. Set synchronously at the top of tick(), before any await,
  // so a concurrent tick scheduled by setInterval bails immediately.
  let inFlight = false;

  const tick = async () => {
    if (inFlight) return;
    inFlight = true;
    try {
      const fireInfo = await dueDateOrNull({ fireDay, fireHour, timezone });
      if (!fireInfo) return;
      const { today, lastFireDate } = fireInfo;

      const sinceSuffix = lastFireDate ? ` (catching up since last fire ${lastFireDate})` : '';
      log.info(`[changelog] firing scheduled run for ${today}${sinceSuffix}`);
      // Persist BEFORE running so a process crash mid-run, a concurrent
      // bot instance, or a setInterval catch-up burst after wake-from-sleep
      // all see lastFireDate=today and skip. If run() throws, this week
      // gets skipped — recover with `npm run changelog`.
      await fs.writeFile(
        LAST_FIRE_PATH,
        JSON.stringify({ lastFireDate: today }, null, 2),
      );
      // Pass the previous lastFireDate as `since` so a missed-week run
      // automatically covers the gap (last-fire → today) instead of only
      // the default 7-day window. The callback should forward this to
      // runWeeklyChangelog.
      await run({ since: lastFireDate });
    } catch (err) {
      log.error?.('[changelog] scheduled run failed:', err);
    } finally {
      inFlight = false;
    }
  };
  const interval = setInterval(tick, pollMs);
  interval.unref();
  log.info(
    `[changelog] scheduled poll every ${pollMs / 1000}s, fires on ${fireDay} ${fireHour}:00 ${timezone}`,
  );
  return () => clearInterval(interval);
}

async function dueDateOrNull({ fireDay, fireHour, timezone }) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    weekday: 'short',
    hour: 'numeric',
    minute: 'numeric',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour12: false,
  });
  const parts = Object.fromEntries(
    fmt.formatToParts(new Date()).map((p) => [p.type, p.value]),
  );
  if (parts.weekday !== fireDay) return null;
  const hour = parseInt(parts.hour, 10);
  // Fire window: [fireHour, fireHour+1). Bot reboots inside the window won't double-post
  // because of the lastFireDate guard below.
  if (hour < fireHour || hour >= fireHour + 1) return null;
  const today = `${parts.year}-${parts.month}-${parts.day}`;
  let last;
  try {
    const raw = await fs.readFile(LAST_FIRE_PATH, 'utf-8');
    last = JSON.parse(raw).lastFireDate;
  } catch {
    last = null;
  }
  if (last === today) return null;
  // Return both: today is the fire-marker, lastFireDate is the window-start
  // hint for catch-up runs. lastFireDate is null on the very first fire.
  return { today, lastFireDate: last || null };
}
