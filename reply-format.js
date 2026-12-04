import { threadLastActivityMs } from './thread-cache.js';

/**
 * Build the threaded Slack reply from matcher output.
 *
 * Cited items are listed newest first (a thread's last reply, a doc's as_of date):
 * the most recent information is treated as the most relevant. Docs with no date
 * (not machine-checked) sort last because their real age is unknown.
 */
export async function formatReply({ suggestedReply, matches, docMatches = [], cache, docs }) {
  const items = [];
  for (const m of matches.slice(0, 3)) {
    const t = cache.getByIndex(m.index);
    if (t) items.push({ kind: 'thread', m, t, at: threadLastActivityMs(t) });
  }
  for (const m of docMatches.slice(0, 2)) {
    const p = docs?.getPage(m.index);
    if (p) items.push({ kind: 'doc', m, p, at: p.asOf ? Date.parse(p.asOf) : null });
  }
  items.sort((a, b) => (b.at ?? -Infinity) - (a.at ?? -Infinity));

  const hasThreads = items.some((i) => i.kind === 'thread');
  const hasDocs = items.some((i) => i.kind === 'doc');

  const lines = [];
  if (hasThreads && hasDocs) lines.push('👋 I found some docs and past threads that look related:');
  else if (hasDocs) lines.push('👋 These SDK docs look related to your question:');
  else lines.push("👋 I found some past threads that look related:");
  lines.push('');

  for (const item of items) {
    const conf = Math.round(item.m.confidence * 100);
    if (item.kind === 'doc') {
      lines.push(`• <${item.p.url}|${slackEscape(item.p.title)}> (SDK docs, ${conf}% match) — ${item.m.reason}`);
      continue;
    }
    const { t } = item;
    const permalink = await cache.getPermalink(item.m.index);
    const link = permalink || `(thread ts=${t.ts})`;
    const snippet = t.text.replace(/\s+/g, ' ').slice(0, 120);
    lines.push(`• <${link}|Past thread> (${shortDate(item.at)}, ${conf}% match) — ${item.m.reason}`);
    lines.push(`  > _${snippet}${t.text.length > 120 ? '…' : ''}_`);
  }

  if (suggestedReply) {
    lines.push('');
    lines.push(hasDocs ? '*Possible solution:*' : '*Possible solution based on those threads:*');
    lines.push(cleanSuggestedReply(suggestedReply));
  }

  lines.push('');
  lines.push("_I'm a bot — verify before relying on this. React with 👎 if this wasn't helpful._");

  return lines.join('\n');
}

// Backstop for the matcher's prompt rules. Seen in testing: "(threads [412], [294])",
// "[guide](https://sdk.transfrinc.com)" pointing at the retired site, and **bold**.
// The sources are already listed above the reply, so references and links are dropped.
function cleanSuggestedReply(s) {
  return s
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\s*\((?:threads?|docs?)?\s*(?:\[D?\d+\](?:,\s*|\s+and\s+)?)+\)/gi, '')
    .replace(/\s*\[D?\d+\]/g, '')
    .replace(/\*\*([^*]+)\*\*/g, '*$1*');
}

function shortDate(ms) {
  const d = new Date(ms);
  const sameYear = d.getFullYear() === new Date().getFullYear();
  return d.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    ...(sameYear ? {} : { year: 'numeric' }),
    timeZone: 'America/New_York',
  });
}

// Link text in Slack mrkdwn: &, <, > must be escaped and | would end the label.
function slackEscape(s) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\|/g, '/');
}
