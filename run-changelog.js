/**
 * Standalone runner for the weekly SDK changelog.
 *
 * Usage:
 *   npm run changelog                       -- post to the configured channel
 *   npm run changelog -- --dry-run          -- print rendered text, don't post
 *   npm run changelog -- --since=YYYY-MM-DD -- override window start (else
 *                                              reads .changelog-last-fire.json)
 *
 * Useful for: weekly cron, manual smoke test, debugging output without
 * spamming the channel. The bot's in-process scheduler does the same thing
 * automatically — this script is just for one-off runs and catch-up posts.
 *
 * Window-start resolution (highest precedence first):
 *   1. --since=YYYY-MM-DD CLI flag
 *   2. .changelog-last-fire.json (so manual runs default to catch-up mode)
 *   3. now - CHANGELOG_DAYS_BACK days (env, default 7)
 */
import 'dotenv/config';
import fs from 'fs/promises';
import path from 'path';
import { WebClient } from '@slack/web-api';
import { runWeeklyChangelog } from './weekly-changelog.js';

const {
  SLACK_BOT_TOKEN,
  CHANGELOG_CHANNEL_ID,
  SUPPORT_CHANNEL_ID,
  GITHUB_ORG = 'Transfr-Inc',
  CHANGELOG_REPOS,
  JIRA_EMAIL,
  JIRA_API_TOKEN,
  JIRA_BASE_URL = 'https://transfrvr.atlassian.net',
  CHANGELOG_DAYS_BACK = '7',
  CONFLUENCE_SPACE_KEY,
  CONFLUENCE_PAGE_TITLE,
  CONFLUENCE_PARENT_PAGE_ID,
} = process.env;

const dryRun = process.argv.includes('--dry-run');
const skipSlack = process.argv.includes('--skip-slack');
const sinceArg = process.argv.find((a) => a.startsWith('--since='));
const sinceCli = sinceArg ? sinceArg.slice('--since='.length) : null;

// Resolve window start: --since flag > .changelog-last-fire.json > daysBack
let since = sinceCli;
if (!since) {
  try {
    const raw = await fs.readFile(
      path.join(process.cwd(), '.changelog-last-fire.json'),
      'utf-8',
    );
    since = JSON.parse(raw).lastFireDate || null;
  } catch (_) {
    since = null;
  }
}

if (!SLACK_BOT_TOKEN) {
  console.error('Missing SLACK_BOT_TOKEN');
  process.exit(1);
}
const channelId = CHANGELOG_CHANNEL_ID || SUPPORT_CHANNEL_ID;
if (!channelId) {
  console.error('Missing CHANGELOG_CHANNEL_ID (or SUPPORT_CHANNEL_ID as fallback)');
  process.exit(1);
}

const slackClient = new WebClient(SLACK_BOT_TOKEN);

const repos = CHANGELOG_REPOS
  ? CHANGELOG_REPOS.split(',').map((s) => s.trim()).filter(Boolean)
  : undefined;

try {
  const result = await runWeeklyChangelog({
    slackClient,
    channelId,
    org: GITHUB_ORG,
    repos,
    jiraEmail: JIRA_EMAIL,
    jiraApiToken: JIRA_API_TOKEN,
    jiraBaseUrl: JIRA_BASE_URL,
    daysBack: parseInt(CHANGELOG_DAYS_BACK, 10),
    since,
    confluenceSpaceKey: CONFLUENCE_SPACE_KEY,
    confluencePageTitle: CONFLUENCE_PAGE_TITLE,
    confluenceParentPageId: CONFLUENCE_PARENT_PAGE_ID,
    dryRun,
    skipSlack,
    log: console,
  });
  if (dryRun && result?.rendered) {
    console.log('\n========= RENDERED CHANGELOG =========\n');
    console.log(result.rendered);
    console.log('\n========= END RENDERED =========\n');
  } else if (!result) {
    console.log('No changelog produced (no PRs in window or no user-facing items).');
  }
} catch (err) {
  console.error('[fatal]', err);
  process.exit(1);
}
