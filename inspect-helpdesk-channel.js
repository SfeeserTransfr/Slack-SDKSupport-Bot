// One-shot: fetch recent messages from the helpdesk-mirror channel and dump
// the fields that matter for distinguishing end-user questions from support
// team replies. Delete after we've designed the filter.
import 'dotenv/config';
import { WebClient } from '@slack/web-api';

const CHANNEL = 'C07MLNBMFM3';
const LIMIT = 30;

const client = new WebClient(process.env.SLACK_BOT_TOKEN);

const res = await client.conversations.history({ channel: CHANNEL, limit: LIMIT });
console.log(`Fetched ${res.messages.length} messages.\n`);

for (const m of res.messages.reverse()) {
  console.log('---');
  console.log(`ts=${m.ts}  user=${m.user || '-'}  bot_id=${m.bot_id || '-'}  app_id=${m.app_id || '-'}  username=${m.username || '-'}  subtype=${m.subtype || '-'}`);
  if (m.text) console.log(`  text: "${m.text.slice(0, 200).replace(/\n/g, ' ⏎ ')}"${m.text.length > 200 ? ' …' : ''}`);
  if (m.attachments?.length) {
    for (const a of m.attachments) {
      console.log(`  attachment: title="${a.title || ''}" author_name="${a.author_name || ''}" fallback="${(a.fallback || '').slice(0, 80)}" pretext="${(a.pretext || '').slice(0, 80)}"`);
      if (a.fields?.length) {
        for (const f of a.fields) {
          console.log(`    field: ${f.title} = ${(f.value || '').slice(0, 80)}`);
        }
      }
    }
  }
  if (m.blocks?.length) {
    console.log(`  blocks: ${m.blocks.length} block(s), types=[${m.blocks.map((b) => b.type).join(',')}]`);
  }
}
