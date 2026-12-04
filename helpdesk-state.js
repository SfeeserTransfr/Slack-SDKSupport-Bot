/**
 * Tiny on-disk state for the helpdesk-mirror channel: just a set of ticket
 * IDs we've already responded to. The bot replies once per ticket — to the
 * first message we see — so subsequent messages on the same ticket get
 * skipped.
 *
 * Why not in-memory: we don't want a restart to cause double-replies on
 * tickets that were already handled.
 */
import fs from 'fs/promises';
import path from 'path';
import { parseHelpdeskMessage } from './helpdesk-handler.js';

const STATE_PATH = path.join(process.cwd(), '.helpdesk-tickets-seen.json');

export class HelpdeskState {
  constructor() {
    this.seen = new Set();
    this._loadedFromDisk = false;
  }

  async load() {
    try {
      const raw = await fs.readFile(STATE_PATH, 'utf-8');
      const data = JSON.parse(raw);
      this.seen = new Set(data.seenTickets || []);
      this._loadedFromDisk = true;
      console.log(`[helpdesk] loaded ${this.seen.size} previously-seen ticket(s)`);
    } catch (_) {
      console.log('[helpdesk] no existing ticket state, will seed from channel history');
    }
  }

  async _save() {
    await fs.writeFile(
      STATE_PATH,
      JSON.stringify({ seenTickets: [...this.seen] }, null, 2),
    );
  }

  hasSeen(ticketId) {
    return this.seen.has(String(ticketId));
  }

  async markSeen(ticketId) {
    this.seen.add(String(ticketId));
    await this._save();
  }

  /**
   * One-time initialization: when there's no existing state file, mark every
   * ticket already visible in the channel as "seen" so the bot doesn't
   * ambush in-flight tickets it has no full context on. After the first
   * boot, the persisted state file makes this a no-op.
   *
   * Skipped if the state file already existed on disk — once we have a
   * record, that's the source of truth, even if it's empty.
   */
  async seedFromChannelHistoryIfNeeded(slackClient, channelId, { lookbackDays = 30 } = {}) {
    if (this._loadedFromDisk) return 0;
    const oldest = Math.floor(Date.now() / 1000) - lookbackDays * 86400;
    let cursor;
    let count = 0;
    do {
      const res = await slackClient.conversations.history({
        channel: channelId,
        oldest: String(oldest),
        limit: 200,
        cursor,
      });
      for (const m of res.messages || []) {
        const parsed = parseHelpdeskMessage(m.text);
        if (parsed && !this.seen.has(parsed.ticketId)) {
          this.seen.add(parsed.ticketId);
          count++;
        }
      }
      cursor = res.response_metadata?.next_cursor;
    } while (cursor);
    if (count > 0) {
      await this._save();
    }
    console.log(`[helpdesk] seeded ${count} in-flight ticket(s) from channel history`);
    return count;
  }
}
