/**
 * Standalone runner for the weekly SDK changelog.
 *
 * Usage:
 *   npm run changelog              -- post to the configured channel
 *   npm run changelog -- --dry-run -- print rendered text, don't post
 *
 * Useful for: weekly cron, manual smoke test, debugging output without
 * spamming the channel. The bot's in-process scheduler does the same thing
 * automatically — this script is just for one-off runs.
 */
import 'dotenv/config';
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
} = process.env;

const dryRun = process.argv.includes('--dry-run');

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
    dryRun,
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
