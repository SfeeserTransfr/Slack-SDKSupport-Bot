/**
 * Standalone script to rebuild the thread cache.
 * Run via cron weekly, e.g.:
 *   0 4 * * 0  cd /path/to/bot && npm run build-cache
 *
 * Note: the running bot already does an incremental refresh every
 * REBUILD_INTERVAL_DAYS — this standalone script is mainly useful when
 * the bot isn't running 24/7, or for a manual full rebuild on demand.
 *
 * Usage: `node build-cache.js` for a full rebuild,
 *        `node build-cache.js --incremental` for an incremental refresh.
 */
import 'dotenv/config';
import { WebClient } from '@slack/web-api';
import { ThreadCache } from './thread-cache.js';

const { SLACK_BOT_TOKEN, SUPPORT_CHANNEL_ID, HELPDESK_CHANNEL_ID, HISTORY_DAYS = '360' } = process.env;
const incremental = process.argv.includes('--incremental');

if (!SLACK_BOT_TOKEN || !SUPPORT_CHANNEL_ID) {
  console.error('Missing SLACK_BOT_TOKEN or SUPPORT_CHANNEL_ID');
  process.exit(1);
}

const channelIds = [SUPPORT_CHANNEL_ID];
const channelLabels = { [SUPPORT_CHANNEL_ID]: 'sdk-support' };
if (HELPDESK_CHANNEL_ID) {
  channelIds.push(HELPDESK_CHANNEL_ID);
  channelLabels[HELPDESK_CHANNEL_ID] = 'helpdesk-mirror';
}

const client = new WebClient(SLACK_BOT_TOKEN);
const cache = new ThreadCache({
  slackClient: client,
  channelIds,
  channelLabels,
  historyDays: parseInt(HISTORY_DAYS, 10),
});

if (incremental) {
  await cache.load();
  await cache.buildIncremental();
} else {
  await cache.build();
}
console.log('Done.');
