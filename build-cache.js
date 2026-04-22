/**
 * Standalone script to rebuild the thread cache.
 * Run via cron daily, e.g.:
 *   0 4 * * *  cd /path/to/bot && npm run build-cache
 */
import 'dotenv/config';
import { WebClient } from '@slack/web-api';
import { ThreadCache } from './thread-cache.js';

const { SLACK_BOT_TOKEN, SUPPORT_CHANNEL_ID, HISTORY_DAYS = '90' } = process.env;

if (!SLACK_BOT_TOKEN || !SUPPORT_CHANNEL_ID) {
  console.error('Missing SLACK_BOT_TOKEN or SUPPORT_CHANNEL_ID');
  process.exit(1);
}

const client = new WebClient(SLACK_BOT_TOKEN);
const cache = new ThreadCache({
  slackClient: client,
  channelId: SUPPORT_CHANNEL_ID,
  historyDays: parseInt(HISTORY_DAYS, 10),
});

await cache.build();
console.log('Done.');
